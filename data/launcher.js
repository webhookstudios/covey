#!/usr/bin/gjs -m
// What the "Covey" entry in the apps menu runs.
//
//   covey               turn the extension on if needed and open its settings
//   covey --edit ID     open the settings with that folder shown
//   covey --folder ID   show a folder's apps in a small window. A folder in
//                       the dock runs this only while the extension is off;
//                       with it on, the dock opens the folder itself.

import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import PangoCairo from 'gi://PangoCairo';
import Gdk from 'gi://Gdk?version=4.0';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango';

const UUID = 'covey@webhookstudios.github.io';
const APP_ID = 'io.github.webhookstudios.Covey';
const SCHEMA = 'org.gnome.shell.extensions.covey';

function run(...argv) {
    try {
        const process = Gio.Subprocess.new(argv,
            Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
        process.wait(null);
        return process.get_successful();
    } catch {
        return false;
    }
}

function extensionDir() {
    return [GLib.get_user_data_dir(), ...GLib.get_system_data_dirs()]
        .map(base => GLib.build_filenamev([base, 'gnome-shell', 'extensions', UUID]))
        .find(d => GLib.file_test(`${d}/metadata.json`, GLib.FileTest.EXISTS)) ?? null;
}

// The package puts the schema with the system's; a per-user install keeps it
// inside the extension.
function coveySettings() {
    const system = Gio.SettingsSchemaSource.get_default();
    let schema = system.lookup(SCHEMA, true);
    const dir = extensionDir();
    if (!schema && dir && GLib.file_test(`${dir}/schemas/gschemas.compiled`, GLib.FileTest.EXISTS)) {
        const source = Gio.SettingsSchemaSource.new_from_directory(`${dir}/schemas`, system, false);
        schema = source.lookup(SCHEMA, false);
    }
    return schema ? new Gio.Settings({settings_schema: schema}) : null;
}

function markEnabled() {
    const settings = new Gio.Settings({schema_id: 'org.gnome.shell'});
    const enabled = settings.get_strv('enabled-extensions');
    if (!enabled.includes(UUID))
        settings.set_strv('enabled-extensions', [...enabled, UUID]);
    const disabled = settings.get_strv('disabled-extensions');
    if (disabled.includes(UUID))
        settings.set_strv('disabled-extensions', disabled.filter(id => id !== UUID));
    Gio.Settings.sync();
}

// The Sedge look for this window. The kit ships inside the installed extension.
function styleWindow(window) {
    const base = extensionDir();
    const dir = base ? `${base}/sedge` : null;
    if (!dir || !GLib.file_test(`${dir}/sedge-scoped.css`, GLib.FileTest.EXISTS))
        return;
    const fontmap = PangoCairo.FontMap.get_default();
    for (const font of ['YoungSerif-Regular.ttf', 'PublicSans[wght].ttf'])
        try {
            fontmap.add_font_file?.(`${dir}/fonts/${font}`);
        } catch {
            // The system font is fine.
        }
    const sheet = name => {
        const provider = new Gtk.CssProvider();
        provider.load_from_path(`${dir}/${name}`);
        return provider;
    };
    const display = Gdk.Display.get_default();
    const priority = Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION - 1;
    Gtk.StyleContext.add_provider_for_display(display, sheet('sedge-scoped.css'), priority);
    const dark = sheet('sedge-scoped-dark.css');
    const manager = Adw.StyleManager.get_default();
    const follow = () => {
        if (manager.get_dark())
            Gtk.StyleContext.add_provider_for_display(display, dark, priority);
        else
            Gtk.StyleContext.remove_provider_for_display(display, dark);
    };
    manager.connect('notify::dark', follow);
    follow();
    window.add_css_class('sedge');
}

function statusWindow(app, title, description) {
    const page = new Adw.StatusPage({icon_name: APP_ID, title, description, vexpand: true});
    const close = new Gtk.Button({
        label: 'Close',
        halign: Gtk.Align.CENTER,
        css_classes: ['pill', 'suggested-action'],
    });
    page.set_child(close);
    const view = new Adw.ToolbarView({content: page});
    view.add_top_bar(new Adw.HeaderBar());
    const window = new Adw.ApplicationWindow({
        application: app,
        title: 'Covey',
        default_width: 460,
        default_height: 470,
        content: view,
    });
    close.connect('clicked', () => window.close());
    styleWindow(window);
    window.present();
}

function openSettings(app) {
    markEnabled();
    // `info` fails while the running shell has not loaded the extension.
    if (run('gnome-extensions', 'info', UUID)) {
        run('gnome-extensions', 'prefs', UUID);
    } else {
        statusWindow(app, 'Log out to finish',
            'Covey is installed and will turn on the next time you log in.\n' +
            'Log out and back in, then open Covey again for its settings.');
    }
}

// The folder in a small window, for when the extension is off.
function folderWindow(app, folderId) {
    const settings = coveySettings();
    let folder = null;
    try {
        folder = JSON.parse(settings?.get_string('folders') ?? '[]').find(f => f?.id === folderId) ?? null;
    } catch {
        folder = null;
    }
    if (!folder) {
        statusWindow(app, 'Folder not found', 'This folder was deleted. Right-click it in the dock to unpin it.');
        return;
    }

    const flow = new Gtk.FlowBox({
        selection_mode: Gtk.SelectionMode.NONE,
        max_children_per_line: 4,
        min_children_per_line: 1,
        homogeneous: true,
        column_spacing: 6,
        row_spacing: 6,
        margin_top: 12, margin_bottom: 18, margin_start: 18, margin_end: 18,
        valign: Gtk.Align.START,
    });
    let window = null;
    for (const id of folder.apps ?? []) {
        let info = null;
        try {
            info = GioUnix.DesktopAppInfo.new(id);
        } catch {
            info = null;
        }
        if (!info)
            continue;
        const image = new Gtk.Image({pixel_size: 56});
        if (info.get_icon())
            image.gicon = info.get_icon();
        else
            image.icon_name = 'application-x-executable';
        const label = new Gtk.Label({
            label: info.get_display_name(),
            ellipsize: Pango.EllipsizeMode.END,
            max_width_chars: 12,
            justify: Gtk.Justification.CENTER,
        });
        const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 6});
        box.append(image);
        box.append(label);
        const button = new Gtk.Button({child: box, css_classes: ['flat'], tooltip_text: `Open ${info.get_display_name()}`});
        button.connect('clicked', () => {
            try {
                info.launch([], Gdk.Display.get_default().get_app_launch_context());
            } catch (e) {
                console.error(e.message);
            }
            window?.close();
        });
        flow.append(button);
    }

    const content = flow.get_first_child() ? flow : new Adw.StatusPage({
        icon_name: 'folder-symbolic',
        title: 'This folder is empty',
        description: 'Turn Covey on to drop apps on the folder, or add them in its settings.',
    });
    const view = new Adw.ToolbarView({content});
    const header = new Adw.HeaderBar();
    const edit = new Gtk.Button({icon_name: 'document-edit-symbolic', tooltip_text: 'Edit this folder'});
    edit.connect('clicked', () => {
        settings?.set_string('edit-folder', folderId);
        Gio.Settings.sync();
        openSettings(app);
        window?.close();
    });
    header.pack_end(edit);
    view.add_top_bar(header);
    window = new Adw.ApplicationWindow({
        application: app,
        title: folder.name ?? 'Folder',
        default_width: 440,
        default_height: 320,
        content: view,
    });
    styleWindow(window);
    window.present();
}

const argv = ARGV ?? [];
const flag = argv[0];
const value = argv[1] ?? '';

// Each folder window is its own instance, so it gets its own app id.
const app = new Adw.Application({
    application_id: flag === '--folder' ? `${APP_ID}.Folder` : APP_ID,
    flags: Gio.ApplicationFlags.NON_UNIQUE,
});
app.connect('activate', () => {
    if (flag === '--folder' && value) {
        folderWindow(app, value);
    } else if (flag === '--edit' && value) {
        const settings = coveySettings();
        settings?.set_string('edit-folder', value);
        Gio.Settings.sync();
        openSettings(app);
    } else {
        openSettings(app);
    }
});
app.run([]);
