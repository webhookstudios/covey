import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import {applyToWindow as applySedge} from './sedge/sedge.js';
import {GSettingsStore, SharedStore} from './sedge/themes.js';
import {themeGroup, themeWindow} from './sedge/theme-picker.js';

import * as Folders from './folders.js';

const esc = text => GLib.markup_escape_text(text, -1);

function appInfo(id) {
    try {
        return GioUnix.DesktopAppInfo.new(id);
    } catch {
        return null;
    }
}

function iconButton(iconName, tooltip, onClick) {
    const button = new Gtk.Button({
        icon_name: iconName,
        tooltip_text: tooltip,
        valign: Gtk.Align.CENTER,
        css_classes: ['flat'],
    });
    button.connect('clicked', onClick);
    return button;
}

function switchRow(settings, key, title, subtitle) {
    const row = new Adw.SwitchRow({title, subtitle: subtitle ?? ''});
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function spinRow(settings, key, title, subtitle, step) {
    const [, [lower, upper]] = settings.settings_schema.get_key(key).get_range().recursiveUnpack();
    const row = new Adw.SpinRow({
        title, subtitle: subtitle ?? '',
        adjustment: new Gtk.Adjustment({lower, upper, step_increment: step, page_increment: step * 4}),
    });
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

// ---- Picking apps -----------------------------------------------------------------

function pickApps(parent, folder, folders, onPicked) {
    const owner = new Map();
    for (const f of folders) {
        for (const app of f.apps)
            owner.set(app, f);
    }
    const apps = Gio.AppInfo.get_all()
        .filter(info => info.should_show() && info.get_id() && !Folders.isFolderApp(info.get_id()))
        .sort((a, b) => a.get_display_name().localeCompare(b.get_display_name()));

    const chosen = new Set();
    const list = new Gtk.ListBox({selection_mode: Gtk.SelectionMode.NONE, css_classes: ['boxed-list']});
    const addButton = new Gtk.Button({
        label: 'Add Apps',
        sensitive: false,
        halign: Gtk.Align.CENTER,
        css_classes: ['pill', 'suggested-action'],
    });
    const sync = () => {
        addButton.sensitive = chosen.size > 0;
        addButton.label = chosen.size === 1 ? 'Add 1 App'
            : chosen.size > 1 ? `Add ${chosen.size} Apps` : 'Add Apps';
    };

    const rows = [];
    for (const info of apps) {
        const id = info.get_id();
        const inThis = folder.apps.includes(id);
        const other = owner.get(id);
        const check = new Gtk.CheckButton({active: inThis, sensitive: !inThis, valign: Gtk.Align.CENTER});
        const row = new Adw.ActionRow({
            title: esc(info.get_display_name()),
            subtitle: inThis ? 'Already in this folder'
                : other ? `Moves here from ${esc(other.name)}` : '',
            activatable_widget: check,
            sensitive: !inThis,
        });
        const image = new Gtk.Image({pixel_size: 32});
        if (info.get_icon())
            image.gicon = info.get_icon();
        else
            image.icon_name = 'application-x-executable';
        row.add_prefix(image);
        row.add_suffix(check);
        check.connect('toggled', () => {
            if (check.active && !inThis)
                chosen.add(id);
            else
                chosen.delete(id);
            sync();
        });
        row._search = `${info.get_display_name()} ${id}`.toLowerCase();
        rows.push(row);
        list.append(row);
    }

    const search = new Gtk.SearchEntry({placeholder_text: 'Search apps', hexpand: true});
    search.connect('search-changed', () => {
        const q = search.text.trim().toLowerCase();
        for (const row of rows)
            row.visible = !q || row._search.includes(q);
    });

    const box = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 12,
        margin_top: 6, margin_bottom: 18, margin_start: 18, margin_end: 18,
    });
    box.append(search);
    box.append(new Gtk.ScrolledWindow({
        child: list,
        vexpand: true,
        hscrollbar_policy: Gtk.PolicyType.NEVER,
        propagate_natural_height: false,
    }));
    box.append(addButton);

    const view = new Adw.ToolbarView({content: box});
    view.add_top_bar(new Adw.HeaderBar());
    const dialog = new Adw.Dialog({
        title: `Add Apps to ${folder.name}`,
        content_width: 440,
        content_height: 560,
        child: view,
    });
    addButton.connect('clicked', () => {
        dialog.close();
        onPicked([...chosen]);
    });
    dialog.present(parent);
    search.grab_focus();
}

// ---- Picking a dock icon -------------------------------------------------------------

const ICON_CHOICES = [
    'folder-documents', 'folder-download', 'folder-music', 'folder-pictures',
    'folder-videos', 'folder-templates', 'folder-publicshare', 'user-home', 'user-bookmarks',
    'applications-games', 'applications-graphics', 'applications-office', 'applications-internet',
    'applications-multimedia', 'applications-development', 'applications-science',
    'applications-utilities', 'applications-system', 'applications-engineering',
    'accessories-text-editor', 'utilities-terminal', 'starred',
];

function iconLabel(icon) {
    if (!icon)
        return 'Folder';
    if (icon === Folders.PREVIEWS)
        return 'App previews';
    if (icon.startsWith('/'))
        return GLib.path_get_basename(icon);
    return icon.replace(/-symbolic$/, '').replace(/[-_]/g, ' ');
}

function setImage(image, icon) {
    if (icon && icon.startsWith('/') && GLib.file_test(icon, GLib.FileTest.EXISTS))
        image.gicon = new Gio.FileIcon({file: Gio.File.new_for_path(icon)});
    else if (icon === Folders.PREVIEWS)
        image.icon_name = 'view-grid-symbolic';
    else
        image.icon_name = icon || 'folder';
}

function pickIcon(parent, folder, onPicked) {
    let dialog = null;
    const choose = icon => {
        dialog.close();
        onPicked(icon);
    };

    const box = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 18,
        margin_top: 6, margin_bottom: 18, margin_start: 18, margin_end: 18,
    });

    const styles = new Adw.PreferencesGroup({title: 'Style'});
    const styleRow = (title, subtitle, icon, value) => {
        const row = new Adw.ActionRow({title, subtitle, activatable: true});
        const image = new Gtk.Image({pixel_size: 32});
        setImage(image, icon);
        row.add_prefix(image);
        if ((folder.icon || '') === value)
            row.add_suffix(new Gtk.Image({icon_name: 'object-select-symbolic'}));
        row.connect('activated', () => choose(value));
        styles.add(row);
    };
    styleRow('Folder', 'The default', 'folder', '');
    styleRow('App previews', 'Up to four of its apps in a small grid', Folders.PREVIEWS, Folders.PREVIEWS);
    box.append(styles);

    const iconsGroup = new Adw.PreferencesGroup({title: 'Icons'});
    const flow = new Gtk.FlowBox({
        selection_mode: Gtk.SelectionMode.NONE,
        max_children_per_line: 6,
        min_children_per_line: 4,
        homogeneous: true,
        column_spacing: 6,
        row_spacing: 6,
    });
    const theme = Gtk.IconTheme.get_for_display(parent.get_display());
    for (const name of ICON_CHOICES) {
        if (!theme.has_icon(name))
            continue;
        const button = new Gtk.Button({
            child: new Gtk.Image({icon_name: name, pixel_size: 48}),
            tooltip_text: iconLabel(name),
            css_classes: folder.icon === name ? ['flat', 'covey-picked'] : ['flat'],
        });
        button.connect('clicked', () => choose(name));
        flow.append(button);
    }
    iconsGroup.add(flow);
    box.append(iconsGroup);

    const own = new Adw.PreferencesGroup({
        title: 'Your Own Image',
        description: 'A PNG or SVG works best. Square images look right in the dock.',
    });
    const pick = new Adw.ButtonRow({title: 'Choose Image…', start_icon_name: 'image-x-generic-symbolic'});
    pick.connect('activated', () => {
        const filter = new Gtk.FileFilter({name: 'Images'});
        filter.add_pixbuf_formats();
        filter.add_mime_type('image/svg+xml');
        const filters = new Gio.ListStore({item_type: Gtk.FileFilter});
        filters.append(filter);
        const files = new Gtk.FileDialog({title: 'Choose an Image', filters, default_filter: filter});
        files.open(parent, null, (_d, result) => {
            try {
                const file = files.open_finish(result);
                if (file?.get_path())
                    choose(file.get_path());
            } catch {
                // Cancelled.
            }
        });
    });
    own.add(pick);
    box.append(own);

    const view = new Adw.ToolbarView({
        content: new Gtk.ScrolledWindow({child: box, hscrollbar_policy: Gtk.PolicyType.NEVER, vexpand: true}),
    });
    view.add_top_bar(new Adw.HeaderBar());
    dialog = new Adw.Dialog({
        title: `Icon for ${folder.name}`,
        content_width: 460,
        content_height: 620,
        child: view,
    });
    dialog.present(parent);
}

// ---- The window ---------------------------------------------------------------------

export default class CoveyPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        applySedge(window, `${this.path}/sedge`);
        const settings = this.getSettings();
        const themes = new SharedStore('io.github.webhookstudios.Covey', 'Covey', new GSettingsStore(settings));
        themeWindow(window, themes, 'covey');
        window.connect('close-request', () => {
            themes.destroy();
            return false;
        });
        const shell = new Gio.Settings({schema_id: 'org.gnome.shell'});
        window._coveySettings = settings;
        window._coveyShell = shell;
        window.set_default_size(620, 720);
        window.search_enabled = false;

        // Folders the user wrote with an older copy of the extension, or set
        // up while it was off, still need their desktop files.
        Folders.writeDesktopFiles(Folders.load(settings));

        window.add(this._foldersPage(window, settings, shell));
        window.add(this._optionsPage(settings, themes));
    }

    _foldersPage(window, settings, shell) {
        const page = new Adw.PreferencesPage({title: 'Folders', icon_name: 'folder-symbolic'});

        const help = new Adw.PreferencesGroup({
            description: 'Each folder sits in the dock like an app. Click it to open its apps. ' +
                'Drop an app on it to add the app, drag it along the dock to move it, ' +
                'and right-click it for Edit Folder.',
        });
        page.add(help);

        const group = new Adw.PreferencesGroup({title: 'Your Folders'});
        group.set_header_suffix(iconButton('list-add-symbolic', 'New folder', () => {
            const folder = Folders.createFolder(settings, shell, {name: nextName()});
            expanded.add(folder.id);
            rebuild();
        }));
        page.add(group);

        const expanded = new Set();
        let rows = [];

        const nextName = () => {
            const names = new Set(Folders.load(settings).map(f => f.name));
            if (!names.has('New Folder'))
                return 'New Folder';
            let n = 2;
            while (names.has(`New Folder ${n}`))
                n++;
            return `New Folder ${n}`;
        };

        const rebuild = () => {
            for (const row of rows)
                group.remove(row);
            rows = [];
            const folders = Folders.load(settings);
            if (!folders.length) {
                const empty = new Adw.ActionRow({
                    title: 'No folders yet',
                    subtitle: 'Add one with the + button, then put apps in it.',
                    sensitive: false,
                });
                group.add(empty);
                rows.push(empty);
                return;
            }
            for (const folder of folders) {
                const row = this._folderRow(window, settings, shell, folder, folders, expanded);
                group.add(row);
                rows.push(row);
            }
        };

        // Rebuilding while a name is being typed would lose it, so wait a moment.
        let pending = 0;
        const queue = () => {
            if (pending)
                GLib.source_remove(pending);
            pending = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
                pending = 0;
                rebuild();
                return GLib.SOURCE_REMOVE;
            });
        };
        const ids = [
            [settings, settings.connect('changed::folders', queue)],
            [shell, shell.connect('changed::favorite-apps', queue)],
        ];

        // "Edit Folder" in the dock asks for one folder to be shown open.
        const openRequested = () => {
            const id = settings.get_string('edit-folder');
            if (!id)
                return;
            settings.set_string('edit-folder', '');
            if (Folders.load(settings).some(f => f.id === id)) {
                expanded.add(id);
                queue();
            }
        };
        ids.push([settings, settings.connect('changed::edit-folder', openRequested)]);
        openRequested();

        window.connect('close-request', () => {
            for (const [obj, id] of ids)
                obj.disconnect(id);
            if (pending)
                GLib.source_remove(pending);
            pending = 0;
            return false;
        });

        rebuild();
        return page;
    }

    _folderRow(window, settings, shell, folder, folders, expanded) {
        const pinned = Folders.isPinned(shell, folder.id);
        const count = folder.apps.length === 1 ? '1 app' : `${folder.apps.length} apps`;
        const row = new Adw.ExpanderRow({
            title: esc(folder.name),
            subtitle: pinned ? count : `${count} · not in the dock`,
            expanded: expanded.has(folder.id),
        });
        const rowIcon = new Gtk.Image({pixel_size: 32});
        setImage(rowIcon, folder.icon);
        row.add_prefix(rowIcon);
        row.connect('notify::expanded', () => {
            if (row.expanded)
                expanded.add(folder.id);
            else
                expanded.delete(folder.id);
        });

        const name = new Adw.EntryRow({title: 'Name', text: folder.name, show_apply_button: true});
        name.connect('apply', () => Folders.renameFolder(settings, folder.id, name.text));
        row.add_row(name);

        const iconRow = new Adw.ActionRow({
            title: 'Dock icon',
            subtitle: esc(iconLabel(folder.icon)),
            activatable: true,
        });
        const preview = new Gtk.Image({pixel_size: 32});
        setImage(preview, folder.icon);
        iconRow.add_prefix(preview);
        iconRow.add_suffix(new Gtk.Image({icon_name: 'go-next-symbolic'}));
        iconRow.connect('activated', () => pickIcon(window, folder,
            icon => Folders.setIcon(settings, folder.id, icon)));
        row.add_row(iconRow);

        const pin = new Adw.SwitchRow({
            title: 'Show in the dock',
            subtitle: 'Turned off, the folder and its apps are kept but hidden.',
            active: pinned,
        });
        pin.connect('notify::active', () => {
            if (pin.active !== Folders.isPinned(shell, folder.id))
                Folders.setPinned(settings, shell, folder.id, pin.active);
        });
        row.add_row(pin);

        folder.apps.forEach((id, i) => {
            const info = appInfo(id);
            const app = new Adw.ActionRow({
                title: esc(info?.get_display_name() ?? id),
                subtitle: info ? '' : 'Not installed',
            });
            const image = new Gtk.Image({pixel_size: 32});
            if (info?.get_icon())
                image.gicon = info.get_icon();
            else
                image.icon_name = 'application-x-executable';
            app.add_prefix(image);

            const up = iconButton('go-up-symbolic', 'Move up',
                () => Folders.moveApp(settings, folder.id, id, -1));
            if (i === 0) {
                up.sensitive = false;
                up.tooltip_text = 'Already first';
            }
            const down = iconButton('go-down-symbolic', 'Move down',
                () => Folders.moveApp(settings, folder.id, id, 1));
            if (i === folder.apps.length - 1) {
                down.sensitive = false;
                down.tooltip_text = 'Already last';
            }
            const remove = iconButton('list-remove-symbolic',
                settings.get_boolean('take-out-of-dock')
                    ? 'Take out of the folder and put back in the dock'
                    : 'Take out of the folder',
                () => Folders.removeApp(settings, shell, folder.id, id));
            app.add_suffix(up);
            app.add_suffix(down);
            app.add_suffix(remove);
            row.add_row(app);
        });

        const add = new Adw.ButtonRow({title: 'Add Apps…', start_icon_name: 'list-add-symbolic'});
        add.connect('activated', () => pickApps(window, folder, folders,
            ids => Folders.addApps(settings, shell, folder.id, ids)));
        row.add_row(add);

        const del = new Adw.ButtonRow({title: 'Delete Folder', css_classes: ['destructive-action']});
        del.connect('activated', () => {
            const dialog = new Adw.AlertDialog({
                heading: `Delete ${folder.name}?`,
                body: settings.get_boolean('take-out-of-dock')
                    ? 'Its apps go back into the dock where the folder was. No apps are uninstalled.'
                    : 'The folder leaves the dock. No apps are uninstalled.',
            });
            dialog.add_response('cancel', 'Cancel');
            dialog.add_response('delete', 'Delete');
            dialog.set_response_appearance('delete', Adw.ResponseAppearance.DESTRUCTIVE);
            dialog.connect('response', (_d, response) => {
                if (response === 'delete')
                    Folders.deleteFolder(settings, shell, folder.id);
            });
            dialog.present(window);
        });
        row.add_row(del);
        return row;
    }

    _optionsPage(settings, themes) {
        const page = new Adw.PreferencesPage({title: 'Options', icon_name: 'preferences-system-symbolic'});
        page.add(themeGroup(themes, {description: 'For this window and the open folders in the dock'}));

        const open = new Adw.PreferencesGroup({title: 'Open Folders'});
        open.add(spinRow(settings, 'columns', 'Columns', 'Apps per row before a new row starts', 1));
        open.add(spinRow(settings, 'popup-icon-size', 'Icon size', 'In pixels', 4));
        open.add(switchRow(settings, 'show-labels', 'Show app names'));
        open.add(switchRow(settings, 'show-running', 'Mark open apps',
            'A small dot under apps that have a window open'));
        page.add(open);

        const dock = new Adw.PreferencesGroup({title: 'Dock'});
        dock.add(switchRow(settings, 'take-out-of-dock', 'Take apps out of the dock',
            'An app put in a folder leaves the dock, and comes back next to the folder when taken out'));
        page.add(dock);
        return page;
    }
}
