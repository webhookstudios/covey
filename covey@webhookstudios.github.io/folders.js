// The folder list and everything that keeps it in step with the dock.
// Used by both the shell side (extension.js) and the settings window, so it
// only needs Gio and GLib.
//
// A folder lives in two places:
//   - the `folders` key: [{id, name, apps: [desktop ids]}]
//   - a small desktop file, covey-folder-<id>.desktop, in the user's
//     applications folder. The dock pins that file like any app, which is
//     what puts the folder in the dock and lets it be dragged into place.
//     The extension then turns that dock icon into a folder.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const PREFIX = 'covey-folder-';
const SUFFIX = '.desktop';
const UUID = 'covey@webhookstudios.github.io';

export const desktopId = id => `${PREFIX}${id}${SUFFIX}`;

export function folderIdOf(appId) {
    if (typeof appId !== 'string' || !appId.startsWith(PREFIX) || !appId.endsWith(SUFFIX))
        return null;
    return appId.slice(PREFIX.length, -SUFFIX.length) || null;
}

export const isFolderApp = appId => folderIdOf(appId) !== null;

function clean(folder) {
    if (!folder || typeof folder !== 'object')
        return null;
    const id = String(folder.id ?? '').replace(/[^A-Za-z0-9_-]/g, '');
    if (!id)
        return null;
    const name = String(folder.name ?? '').replace(/[\r\n\t]+/g, ' ').trim() || 'Folder';
    const apps = [];
    for (const app of Array.isArray(folder.apps) ? folder.apps : []) {
        if (typeof app === 'string' && app.endsWith(SUFFIX) && !isFolderApp(app) && !apps.includes(app))
            apps.push(app);
    }
    return {id, name, apps, icon: cleanIcon(folder.icon)};
}

// A folder's dock icon:
//   ''                 the theme's folder icon (the default)
//   'previews'         a 2 by 2 grid of the apps inside
//   'name-symbolic'... an icon from the icon theme
//   '/path/to/file'    an image the user picked
export const PREVIEWS = 'previews';

function cleanIcon(icon) {
    if (typeof icon !== 'string')
        return '';
    icon = icon.trim();
    if (icon === PREVIEWS || /^[A-Za-z0-9._-]{1,80}$/.test(icon))
        return icon;
    if (icon.startsWith('/') && !/[\r\n]/.test(icon))
        return icon;
    return '';
}

// The Icon= value for the desktop file: what the dock shows while Covey is off.
export function desktopIcon(folder) {
    if (!folder.icon || folder.icon === PREVIEWS)
        return 'folder';
    if (folder.icon.startsWith('/') && !GLib.file_test(folder.icon, GLib.FileTest.EXISTS))
        return 'folder';
    return folder.icon;
}

export function load(settings) {
    let list;
    try {
        list = JSON.parse(settings.get_string('folders'));
    } catch {
        return [];
    }
    if (!Array.isArray(list))
        return [];
    const seen = new Set();
    const folders = [];
    for (const item of list) {
        const folder = clean(item);
        if (folder && !seen.has(folder.id)) {
            seen.add(folder.id);
            folders.push(folder);
        }
    }
    return folders;
}

export function save(settings, folders) {
    settings.set_string('folders', JSON.stringify(folders.map(clean).filter(Boolean)));
}

export function newId() {
    return GLib.uuid_string_random().replace(/-/g, '').slice(0, 10);
}

// ---- Desktop files --------------------------------------------------------------

export function applicationsDir() {
    return GLib.build_filenamev([GLib.get_user_data_dir(), 'applications']);
}

// The command a folder's desktop file runs. It only runs when the extension
// is off (the extension opens the folder itself), and then shows the folder
// in a small window instead.
function launcherCommand() {
    if (GLib.find_program_in_path('covey'))
        return 'covey';
    const userLauncher = GLib.build_filenamev([GLib.get_user_data_dir(), 'covey', 'launcher.js']);
    if (GLib.file_test(userLauncher, GLib.FileTest.EXISTS))
        return `gjs -m "${userLauncher}"`;
    return 'covey';
}

function desktopText(folder, command) {
    return `[Desktop Entry]
Type=Application
Name=${folder.name}
Comment=A folder of apps in the dock
Exec=${command} --folder ${folder.id}
Icon=${desktopIcon(folder)}
Terminal=false
StartupNotify=false
SingleMainWindow=true
Actions=edit;
X-Covey-Folder=${folder.id}

[Desktop Action edit]
Name=Edit Folder
Exec=${command} --edit ${folder.id}
`;
}

function readText(file) {
    try {
        const [, bytes] = file.load_contents(null);
        return new TextDecoder().decode(bytes);
    } catch {
        return null;
    }
}

// Writes a desktop file for every folder and removes the ones for folders
// that are gone. Files are only rewritten when they change, since each write
// makes the shell rescan its apps.
export function writeDesktopFiles(folders) {
    const dir = Gio.File.new_for_path(applicationsDir());
    try {
        dir.make_directory_with_parents(null);
    } catch {
        // Already there.
    }
    const command = launcherCommand();
    const keep = new Set();
    for (const folder of folders) {
        const name = desktopId(folder.id);
        keep.add(name);
        const file = dir.get_child(name);
        const text = desktopText(folder, command);
        if (readText(file) === text)
            continue;
        try {
            file.replace_contents(new TextEncoder().encode(text), null, false,
                Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        } catch (e) {
            console.error(`Covey: could not write ${name}: ${e.message}`);
        }
    }
    try {
        const children = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = children.next_file(null))) {
            const name = info.get_name();
            if (isFolderApp(name) && !keep.has(name))
                dir.get_child(name).delete(null);
        }
        children.close(null);
    } catch {
        // Nothing to tidy.
    }
}

// ---- Editing, with the dock kept in step -----------------------------------------
// `shell` is a Gio.Settings for org.gnome.shell (favorite-apps is the dock).

function dockIds(shell) {
    return shell.get_strv('favorite-apps');
}

function insertAfter(list, anchor, items) {
    const out = list.filter(id => !items.includes(id));
    let at = out.indexOf(anchor);
    at = at < 0 ? out.length : at + 1;
    out.splice(at, 0, ...items);
    return out;
}

function commit(settings, shell, folders, dock) {
    writeDesktopFiles(folders);
    save(settings, folders);
    if (dock && dock.join('\n') !== dockIds(shell).join('\n'))
        shell.set_strv('favorite-apps', dock);
    Gio.Settings.sync();
}

export function isPinned(shell, folderId) {
    return dockIds(shell).includes(desktopId(folderId));
}

// Makes a new folder and pins it to the dock, after `after` if given (a
// desktop id in the dock), else at the end. Returns the folder.
export function createFolder(settings, shell, {name = 'New Folder', apps = [], after = null} = {}) {
    const folders = load(settings);
    const folder = clean({id: newId(), name, apps: []});
    folders.push(folder);
    let dock = dockIds(shell);
    dock = after ? insertAfter(dock, after, [desktopId(folder.id)])
        : [...dock.filter(id => id !== desktopId(folder.id)), desktopId(folder.id)];
    commit(settings, shell, folders, dock);
    if (apps.length)
        addApps(settings, shell, folder.id, apps);
    return folder;
}

export function deleteFolder(settings, shell, folderId) {
    const folders = load(settings);
    const folder = folders.find(f => f.id === folderId);
    if (!folder)
        return;
    const fid = desktopId(folderId);
    let dock = dockIds(shell);
    // Its apps go back where the folder was.
    if (settings.get_boolean('take-out-of-dock') && dock.includes(fid))
        dock = insertAfter(dock, fid, folder.apps.filter(a => !dock.includes(a)));
    dock = dock.filter(id => id !== fid);
    commit(settings, shell, folders.filter(f => f.id !== folderId), dock);
}

export function renameFolder(settings, folderId, name) {
    const folders = load(settings);
    const folder = folders.find(f => f.id === folderId);
    if (!folder)
        return;
    folder.name = String(name).replace(/[\r\n\t]+/g, ' ').trim() || 'Folder';
    writeDesktopFiles(folders);
    save(settings, folders);
}

// Adds apps to a folder. An app lives in one folder at a time, so it leaves
// any other folder first.
export function setIcon(settings, folderId, icon) {
    const folders = load(settings);
    const folder = folders.find(f => f.id === folderId);
    if (!folder)
        return;
    folder.icon = cleanIcon(icon);
    writeDesktopFiles(folders);
    save(settings, folders);
}

export function addApps(settings, shell, folderId, appIds) {
    const folders = load(settings);
    const folder = folders.find(f => f.id === folderId);
    if (!folder)
        return;
    const adding = appIds.filter(a => typeof a === 'string' && !isFolderApp(a));
    for (const other of folders)
        other.apps = other.apps.filter(a => !adding.includes(a));
    for (const app of adding) {
        if (!folder.apps.includes(app))
            folder.apps.push(app);
    }
    let dock = dockIds(shell);
    if (settings.get_boolean('take-out-of-dock'))
        dock = dock.filter(id => !adding.includes(id));
    commit(settings, shell, folders, dock);
}

export function removeApp(settings, shell, folderId, appId) {
    const folders = load(settings);
    const folder = folders.find(f => f.id === folderId);
    if (!folder || !folder.apps.includes(appId))
        return;
    folder.apps = folder.apps.filter(a => a !== appId);
    let dock = dockIds(shell);
    const fid = desktopId(folderId);
    if (settings.get_boolean('take-out-of-dock') && dock.includes(fid) && !dock.includes(appId))
        dock = insertAfter(dock, fid, [appId]);
    commit(settings, shell, folders, dock);
}

export function moveApp(settings, folderId, appId, delta) {
    const folders = load(settings);
    const folder = folders.find(f => f.id === folderId);
    const at = folder?.apps.indexOf(appId) ?? -1;
    const to = at + delta;
    if (at < 0 || to < 0 || to >= folder.apps.length)
        return;
    folder.apps.splice(at, 1);
    folder.apps.splice(to, 0, appId);
    save(settings, folders);
}

export function setPinned(settings, shell, folderId, pinned) {
    const folders = load(settings);
    if (!folders.some(f => f.id === folderId))
        return;
    const fid = desktopId(folderId);
    let dock = dockIds(shell).filter(id => id !== fid);
    if (pinned)
        dock.push(fid);
    commit(settings, shell, folders, dock);
}

export {UUID};
