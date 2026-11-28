// Covey: folders in the Ubuntu dock.
//
// Each folder is pinned to the dock as a small desktop file (see folders.js).
// This side finds those icons in the dock and changes three things on each:
// its picture becomes a grid of the apps inside, a click opens the folder
// above the icon instead of launching anything, and dropping an app on it
// adds the app to the folder. Turning Covey off puts the icons back as they were.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import * as Folders from './folders.js';
import {desktopDark, palette} from './sedge/themes.js';

const DOCK_NAME = 'dashtodockContainer';
const DOCK_SCHEMA = 'org.gnome.shell.extensions.dash-to-dock';
const SIDES = {
    TOP: St.Side.TOP,
    RIGHT: St.Side.RIGHT,
    BOTTOM: St.Side.BOTTOM,
    LEFT: St.Side.LEFT,
};

export default class Covey extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._shellSettings = new Gio.Settings({schema_id: 'org.gnome.shell'});
        const source = Gio.SettingsSchemaSource.get_default();
        this._dockSettings = source.lookup(DOCK_SCHEMA, true)
            ? new Gio.Settings({schema_id: DOCK_SCHEMA}) : null;
        this._appSystem = Shell.AppSystem.get_default();

        this._folders = Folders.load(this._settings);
        Folders.writeDesktopFiles(this._folders);

        this._icons = new Set();     // dock icons we changed
        this._boxes = new Map();     // dock icon box -> its signal ids
        this._sources = new Set();   // GLib sources to remove on disable
        this._popup = null;

        this._settings.connectObject(
            'changed::folders', () => {
                this._folders = Folders.load(this._settings);
                Folders.writeDesktopFiles(this._folders);
                this._refreshIcons();
            },
            'changed::columns', () => this._closePopup(),
            'changed::popup-icon-size', () => this._closePopup(),
            'changed::theme', () => this._closePopup(),
            'changed::scheme', () => this._closePopup(),
            'changed::accent', () => this._closePopup(),
            this);
        this._appSystem.connectObject('installed-changed', () => this._later(() => this._refreshIcons()), this);

        this._hideFromSearch();
        this._watchDrags();

        Main.uiGroup.connectObject('child-added', (_group, child) => this._adopt(child), this);
        for (const child of Main.uiGroup.get_children())
            this._adopt(child);
    }

    disable() {
        this._closePopup(false);
        for (const id of this._sources)
            GLib.source_remove(id);
        this._sources.clear();

        Main.uiGroup.disconnectObject(this);
        this._appSystem.disconnectObject(this);
        this._settings.disconnectObject(this);

        for (const [box, ids] of this._boxes) {
            for (const id of ids)
                box.disconnect(id);
        }
        this._boxes.clear();
        for (const icon of [...this._icons])
            this._restore(icon);
        this._icons.clear();
        if (this._dragMonitor) {
            DND.removeDragMonitor(this._dragMonitor);
            this._dragMonitor = null;
        }
        Main.overview.disconnectObject(this);
        this._highlight(null);
        if (this._searchProvider) {
            delete this._searchProvider.getInitialResultSet;
            this._searchProvider = null;
        }

        // The folders' desktop files stay, so the folders keep their places
        // in the dock for when Covey is turned back on.
        this._settings = null;
        this._shellSettings = null;
        this._dockSettings = null;
        this._appSystem = null;
        this._folders = null;
    }

    _later(fn, ms = 0) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._sources.delete(id);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        this._sources.add(id);
    }

    // Folders are desktop files the dock can pin, so the shell would also
    // offer them as apps in search. Leave them out there.
    _hideFromSearch() {
        const providers = Main.overview.searchController?._searchResults?._providers ?? [];
        const provider = providers.find(p => p.id === 'applications');
        if (!provider)
            return;
        const original = provider.getInitialResultSet;
        provider.getInitialResultSet = async (...args) => {
            const results = await original.apply(provider, args);
            return results.filter(id => !Folders.isFolderApp(id));
        };
        this._searchProvider = provider;
    }

    // ---- Finding the dock ---------------------------------------------------------

    // The dock adds itself to the stage before it is fully built, so this
    // waits for the shell to go idle before looking inside.
    _adopt(child) {
        if (child.name !== DOCK_NAME)
            return;
        this._later(() => this._watchDock(child));
    }

    _watchDock(dock) {
        const box = dock.dash?._box;
        if (!box || this._boxes.has(box))
            return;
        const ids = [
            box.connect('child-added', (_box, item) => this._patchItem(item)),
            box.connect('destroy', () => this._boxes.delete(box)),
        ];
        this._boxes.set(box, ids);
        for (const item of box.get_children())
            this._patchItem(item);
    }

    // ---- Changing a folder's dock icon --------------------------------------------

    _patchItem(item) {
        const icon = item.child;
        const folderId = Folders.folderIdOf(icon?.app?.get_id?.());
        if (!folderId || this._icons.has(icon) || !icon.icon)
            return;

        icon._covey = {folderId, createIcon: icon.icon.createIcon};
        this._icons.add(icon);
        icon.connectObject('destroy', () => this._icons.delete(icon), this);
        icon.add_style_class_name('covey-folder');

        icon.activate = () => this._togglePopup(icon);
        icon.handleDragOver = source => this._dragOver(icon, source);
        icon.acceptDrop = source => this._drop(icon, source);
        icon.shouldShowTooltip = () => icon.hover && !icon._menu?.isOpen &&
            !(this._popup?.icon === icon && this._popup.menu.isOpen);
        icon.icon.createIcon = size => this._makeFolderIcon(icon._covey.folderId, size);
        icon.icon._createIconTexture(icon.icon.iconSize);
    }

    _restore(icon) {
        const saved = icon._covey;
        if (!saved)
            return;
        delete icon.activate;
        delete icon.handleDragOver;
        delete icon.acceptDrop;
        delete icon.shouldShowTooltip;
        icon.disconnectObject(this);
        icon.remove_style_class_name('covey-folder');
        if (icon.icon) {
            icon.icon.createIcon = saved.createIcon;
            icon.icon._createIconTexture(icon.icon.iconSize);
        }
        delete icon._covey;
    }

    _refreshIcons() {
        for (const icon of this._icons) {
            if (icon.icon)
                icon.icon._createIconTexture(icon.icon.iconSize);
        }
    }

    _folder(folderId) {
        return this._folders.find(f => f.id === folderId) ?? null;
    }

    _apps(folder) {
        return (folder?.apps ?? []).map(id => this._appSystem.lookup_app(id)).filter(Boolean);
    }

    // The folder's own icon: the theme's folder icon unless the user picked
    // another icon or an image.
    _makeFolderIcon(folderId, size) {
        const folder = this._folder(folderId);
        if (folder?.icon === Folders.PREVIEWS)
            return this._makePreviewIcon(folder, size);
        let gicon = null;
        const choice = folder?.icon ?? '';
        if (choice.startsWith('/')) {
            if (GLib.file_test(choice, GLib.FileTest.EXISTS))
                gicon = new Gio.FileIcon({file: Gio.File.new_for_path(choice)});
        } else if (choice) {
            gicon = new Gio.ThemedIcon({names: [choice, 'folder']});
        }
        return new St.Icon({
            gicon: gicon ?? new Gio.ThemedIcon({names: ['folder']}),
            icon_size: size,
            style_class: 'covey-folder-logo',
        });
    }

    // A rounded tile with up to four of the folder's apps in a 2 by 2 grid.
    _makePreviewIcon(folder, size) {
        const apps = this._apps(folder).slice(0, 4);
        const pad = Math.max(2, Math.round(size * 0.11));
        const gap = Math.max(1, Math.round(size * 0.06));
        const mini = Math.max(8, Math.floor((size - 2 - pad * 2 - gap) / 2));
        const tile = new St.Widget({
            style_class: 'covey-folder-icon',
            // The 1px border is drawn outside the width, so it comes off the size.
            style: `width: ${size - 2}px; height: ${size - 2}px; border-radius: ${Math.round(size * 0.24)}px;`,
            layout_manager: new Clutter.BinLayout(),
        });
        if (!apps.length) {
            tile.add_child(new St.Icon({
                icon_name: 'folder-symbolic',
                icon_size: Math.round(size * 0.5),
                style_class: 'covey-folder-empty',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                x_expand: true,
                y_expand: true,
            }));
            return tile;
        }
        const layout = new Clutter.GridLayout({column_spacing: 0, row_spacing: 0});
        const grid = new St.Widget({
            layout_manager: layout,
            style: `spacing-rows: ${gap}px;`,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
        });
        apps.forEach((app, i) => {
            const cell = new St.Bin({
                style: `width: ${mini}px; height: ${mini}px;` +
                    `margin-right: ${i % 2 === 0 ? gap : 0}px; margin-bottom: ${i < 2 ? gap : 0}px;`,
                child: app.create_icon_texture(mini),
            });
            layout.attach(cell, i % 2, Math.floor(i / 2), 1, 1);
        });
        tile.add_child(grid);
        return tile;
    }

    // ---- Dropping an app on a folder ------------------------------------------------

    _dropApp(source) {
        const app = source?.app;
        return app instanceof Shell.App ? app : null;
    }

    // Why an app can't be dropped on this folder, or null when it can.
    _dropRefusal(icon, source) {
        const app = this._dropApp(source);
        if (!app)
            return `not an app (${source?.constructor?.name})`;
        if (source === icon)
            return 'the folder itself';
        const id = app.get_id();
        if (!id)
            return 'app without an id';
        if (Folders.isFolderApp(id))
            return 'a folder';
        if (this._folder(icon._covey.folderId)?.apps.includes(id))
            return 'already in this folder';
        return null;
    }

    _canDrop(icon, source) {
        return this._dropRefusal(icon, source) === null;
    }

    _dragOver(icon, source) {
        const refusal = this._dropRefusal(icon, source);
        if (refusal === null) {
            this._highlight(icon);
            return DND.DragMotionResult.COPY_DROP;
        }
        // Once per drag, so a refused drop can be traced in the shell log.
        if (this._refusedSource !== source) {
            this._refusedSource = source;
            console.log(`Covey: can't add ${source?.app?.get_id?.() ?? '?'} to ` +
                `${icon._covey.folderId}: ${refusal}`);
        }
        this._highlight(null);
        return DND.DragMotionResult.CONTINUE;
    }

    _drop(icon, source) {
        this._highlight(null);
        if (!this._canDrop(icon, source))
            return false;
        const id = this._dropApp(source).get_id();
        const folderId = icon._covey.folderId;
        console.log(`Covey: added ${id} to ${folderId}`);
        // Some drag sources (the app grid's folders) tidy themselves up when a
        // drag ends and can drop the app from their folder. Remember where it
        // was and put it back if that happens.
        const gridFolders = this._gridFoldersWith(id);
        // Changing the dock while it is still finishing the drag confuses it.
        this._later(() => Folders.addApps(this._settings, this._shellSettings, folderId, [id]));
        this._later(() => this._restoreGridFolders(id, gridFolders), 1500);
        return true;
    }

    // ---- App grid folders -----------------------------------------------------------

    _gridFolderSettings(child) {
        return new Gio.Settings({
            schema_id: 'org.gnome.desktop.app-folders.folder',
            path: `/org/gnome/desktop/app-folders/folders/${child}/`,
        });
    }

    _gridFoldersWith(appId) {
        const found = [];
        try {
            const root = new Gio.Settings({schema_id: 'org.gnome.desktop.app-folders'});
            for (const child of root.get_strv('folder-children')) {
                const apps = this._gridFolderSettings(child).get_strv('apps');
                const index = apps.indexOf(appId);
                if (index >= 0)
                    found.push({child, index});
            }
        } catch (e) {
            console.log(`Covey: could not read app grid folders: ${e.message}`);
        }
        return found;
    }

    _restoreGridFolders(appId, before) {
        for (const {child, index} of before) {
            try {
                const folder = this._gridFolderSettings(child);
                const apps = folder.get_strv('apps');
                if (apps.includes(appId))
                    continue;
                apps.splice(Math.min(index, apps.length), 0, appId);
                folder.set_strv('apps', apps);
                console.log(`Covey: put ${appId} back in app grid folder ${child}`);
            } catch (e) {
                console.log(`Covey: could not restore ${appId} in ${child}: ${e.message}`);
            }
        }
    }

    // ---- Drop highlight ---------------------------------------------------------------

    // The folder grows a little while an app is held over it, so it's clear
    // the drop will land in the folder and not next to it in the dock.
    _highlight(icon) {
        if (this._highlighted === icon)
            return;
        const previous = this._highlighted;
        this._highlighted = icon;
        for (const [target, on] of [[previous, false], [icon, true]]) {
            const picture = target?.icon?.icon;
            if (!picture)
                continue;
            if (on)
                target.add_style_pseudo_class('drop');
            else
                target.remove_style_pseudo_class('drop');
            picture.set_pivot_point(0.5, 0.5);
            picture.ease({
                scale_x: on ? 1.18 : 1,
                scale_y: on ? 1.18 : 1,
                duration: 120,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
    }

    _watchDrags() {
        this._dragMonitor = {
            dragMotion: event => {
                const icon = this._highlighted;
                if (icon && !(event.targetActor && icon.contains(event.targetActor)))
                    this._highlight(null);
                return DND.DragMotionResult.CONTINUE;
            },
        };
        DND.addDragMonitor(this._dragMonitor);
        const done = () => {
            this._highlight(null);
            this._refusedSource = null;
        };
        Main.overview.connectObject('item-drag-end', done, 'item-drag-cancelled', done, this);
    }

    // ---- The open folder -----------------------------------------------------------

    _side() {
        const position = this._dockSettings?.get_string('dock-position') ?? 'BOTTOM';
        const side = SIDES[position] ?? St.Side.BOTTOM;
        // In a right-to-left layout the dock swaps sides.
        if (Clutter.get_default_text_direction() === Clutter.TextDirection.RTL) {
            if (side === St.Side.LEFT)
                return St.Side.RIGHT;
            if (side === St.Side.RIGHT)
                return St.Side.LEFT;
        }
        return side;
    }

    _togglePopup(icon) {
        if (this._popup?.icon === icon && this._popup.menu.isOpen) {
            this._popup.menu.close(BoxPointer.PopupAnimation.FULL);
            return;
        }
        this._closePopup(false);
        this._openPopup(icon);
    }

    _openPopup(icon) {
        const folder = this._folder(icon._covey.folderId);
        if (!folder)
            return;

        const menu = new PopupMenu.PopupMenu(icon, 0.5, this._side());
        menu.actor.add_style_class_name('covey-popup');
        const colors = this._colors();
        this._paintPopup(menu, colors);
        const manager = new PopupMenu.PopupMenuManager(icon);
        Main.uiGroup.add_child(menu.actor);
        manager.addMenu(menu);
        menu.actor.hide();

        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'covey-popup-item',
        });
        const content = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'covey-popup-content',
            // The item is not clickable, so the shell would grey its text.
            style: `color: ${colors.window_fg};`,
            x_expand: true,
        });
        content.add_child(new St.Label({text: folder.name, style_class: 'covey-popup-title'}));

        const apps = this._apps(folder);
        let first = null;
        if (!apps.length) {
            content.add_child(new St.Label({
                text: 'This folder is empty.\nDrop an app on the folder to add it.',
                style_class: 'covey-popup-empty',
            }));
        } else {
            const columns = Math.min(apps.length, this._settings.get_int('columns'));
            const layout = new Clutter.GridLayout({column_homogeneous: true, row_homogeneous: true});
            const grid = new St.Widget({layout_manager: layout, style_class: 'covey-popup-grid'});
            apps.forEach((app, i) => {
                const button = this._appButton(app, menu, colors);
                layout.attach(button, i % columns, Math.floor(i / columns), 1, 1);
                first ??= button;
            });
            content.add_child(grid);
        }
        item.add_child(content);
        menu.addMenuItem(item);

        const popup = {icon, menu, manager, dash: this._dashOf(icon)};
        this._popup = popup;
        menu.connect('open-state-changed', (_menu, open) => {
            icon.setForcedHighlight?.(open);
            if (!open) {
                this._releaseDock(popup);
                this._later(() => this._destroyPopup(popup), 300);
            }
        });
        Main.overview.connectObject('hiding', () => menu.close(), menu);

        // Keep a dock that hides itself up while the folder is open. Without
        // this, opening the folder takes the pointer off the dock, the dock
        // slides away when a window is under it, and the folder goes with it.
        // The dock's own menus do the same through these two hooks.
        icon.emit('menu-state-changed', true);
        if (popup.dash && 'requiresVisibility' in popup.dash) {
            popup.dash.requiresVisibility = true;
            popup.holdsDock = true;
        }

        menu.open(BoxPointer.PopupAnimation.FULL);
        icon.emit('sync-tooltip');
        if (first)
            first.grab_key_focus();
    }

    // The open folder takes the colors of the theme picked in Covey's
    // settings (Sedge by default, light or dark with the desktop). Shore
    // restyles the dock itself, not the menus that open from it, so this
    // sits over either look.
    _colors() {
        const choice = Object.fromEntries(['theme', 'scheme', 'accent']
            .map(key => [key, this._settings.get_string(key)]));
        const [pal, dark] = palette(choice, desktopDark());
        return {...pal, dark};
    }

    _paintPopup(menu, c) {
        menu.actor.add_style_class_name(c.dark ? 'covey-dark' : 'covey-light');
        menu.actor.style = `-arrow-background-color: ${c.popover_bg}; ` +
            `-arrow-border-color: ${c.line}; color: ${c.window_fg};`;
        menu.box.style = `background-color: ${c.popover_bg}; ` +
            `border-color: ${c.line}; color: ${c.window_fg};`;
    }

    _appButton(app, menu, colors) {
        const iconSize = this._settings.get_int('popup-icon-size');
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(app.create_icon_texture(iconSize));
        // The open-app dot sits in its own row under the icon, so every
        // button is the same height. (A negative margin here once made St
        // read a height of -1 as about 4 billion pixels, pushing the whole
        // folder off screen whenever one of its apps was open.)
        if (this._settings.get_boolean('show-running')) {
            const running = app.state !== Shell.AppState.STOPPED;
            box.add_child(new St.Widget({
                style_class: 'covey-running-dot',
                style: `background-color: ${colors.accent_bg};`,
                opacity: running ? 255 : 0,
                x_align: Clutter.ActorAlign.CENTER,
            }));
        }
        if (this._settings.get_boolean('show-labels')) {
            const label = new St.Label({
                text: app.get_name(),
                style_class: 'covey-app-label',
                style: `width: ${iconSize + 32}px;`,
                x_align: Clutter.ActorAlign.CENTER,
            });
            label.clutter_text.ellipsize = 3; // Pango.EllipsizeMode.END
            label.clutter_text.line_alignment = 1; // Pango.Alignment.CENTER
            box.add_child(label);
        }
        const button = new St.Button({
            style_class: 'covey-app',
            child: box,
            can_focus: true,
            track_hover: true,
            button_mask: St.ButtonMask.ONE | St.ButtonMask.TWO,
            accessible_name: app.get_name(),
        });
        // The focus ring in the theme's accent (CSS can only reach the
        // desktop's own accent).
        button.connect('key-focus-in', () => {
            button.style = `box-shadow: inset 0 0 0 2px ${colors.accent_bg};`;
        });
        button.connect('key-focus-out', () => {
            button.style = null;
        });
        button.connect('clicked', (_button, mouseButton) => {
            menu.close(BoxPointer.PopupAnimation.FULL);
            this._launch(app, mouseButton);
        });
        return button;
    }

    // Same as a dock icon: a click opens or switches to the app; a middle
    // click or Ctrl+click opens a new window.
    _launch(app, mouseButton) {
        const event = Clutter.get_current_event();
        const ctrl = event && (event.get_state() & Clutter.ModifierType.CONTROL_MASK) !== 0;
        const wantNew = ctrl || mouseButton === Clutter.BUTTON_MIDDLE;
        if (wantNew && app.can_open_new_window() && app.state === Shell.AppState.RUNNING)
            app.open_new_window(-1);
        else
            app.activate();
        Main.overview.hide();
    }

    // The dock's dash: the actor above the icon that the dock reads its
    // requires-visibility flag from.
    _dashOf(icon) {
        for (let actor = icon.get_parent(); actor; actor = actor.get_parent()) {
            const delegate = actor._delegate;
            if (delegate && delegate !== icon && 'requiresVisibility' in delegate)
                return delegate;
        }
        return null;
    }

    _releaseDock(popup) {
        if (popup.released)
            return;
        popup.released = true;
        if (popup.holdsDock && popup.dash) {
            try {
                popup.dash.requiresVisibility = false;
            } catch {
                // The dock was rebuilt meanwhile.
            }
        }
        try {
            popup.icon.emit('menu-state-changed', false);
        } catch {
            // The icon is gone.
        }
    }

    _closePopup(animate = true) {
        const popup = this._popup;
        if (!popup)
            return;
        if (animate && popup.menu.isOpen)
            popup.menu.close(BoxPointer.PopupAnimation.FULL);
        else
            this._destroyPopup(popup);
    }

    _destroyPopup(popup) {
        if (popup.destroyed)
            return;
        popup.destroyed = true;
        this._releaseDock(popup);
        if (this._popup === popup)
            this._popup = null;
        if (popup.menu.isOpen)
            popup.menu.close(BoxPointer.PopupAnimation.NONE);
        Main.overview.disconnectObject(popup.menu);
        popup.manager.removeMenu(popup.menu);
        popup.menu.destroy();
    }
}
