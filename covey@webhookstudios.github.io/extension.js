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
            this);
        this._appSystem.connectObject('installed-changed', () => this._later(() => this._refreshIcons()), this);

        this._hideFromSearch();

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
        icon.handleDragOver = source => this._canDrop(icon, source)
            ? DND.DragMotionResult.COPY_DROP : DND.DragMotionResult.CONTINUE;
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

    _canDrop(icon, source) {
        const app = this._dropApp(source);
        if (!app || source === icon)
            return false;
        const id = app.get_id();
        if (!id || Folders.isFolderApp(id))
            return false;
        return !this._folder(icon._covey.folderId)?.apps.includes(id);
    }

    _drop(icon, source) {
        if (!this._canDrop(icon, source))
            return false;
        const id = this._dropApp(source).get_id();
        const folderId = icon._covey.folderId;
        // Changing the dock while it is still finishing the drag confuses it.
        this._later(() => Folders.addApps(this._settings, this._shellSettings, folderId, [id]));
        return true;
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
                const button = this._appButton(app, menu);
                layout.attach(button, i % columns, Math.floor(i / columns), 1, 1);
                first ??= button;
            });
            content.add_child(grid);
        }
        item.add_child(content);
        menu.addMenuItem(item);

        const popup = {icon, menu, manager};
        this._popup = popup;
        menu.connect('open-state-changed', (_menu, open) => {
            icon.emit('menu-state-changed', open);
            icon.setForcedHighlight?.(open);
            if (!open)
                this._later(() => this._destroyPopup(popup), 300);
        });
        Main.overview.connectObject('hiding', () => menu.close(), menu);

        menu.open(BoxPointer.PopupAnimation.FULL);
        icon.emit('sync-tooltip');
        if (first)
            first.grab_key_focus();
    }

    _appButton(app, menu) {
        const iconSize = this._settings.get_int('popup-icon-size');
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
        });
        const iconBin = new St.Widget({layout_manager: new Clutter.BinLayout()});
        iconBin.add_child(app.create_icon_texture(iconSize));
        if (this._settings.get_boolean('show-running') && app.state !== Shell.AppState.STOPPED) {
            iconBin.add_child(new St.Widget({
                style_class: 'covey-running-dot',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.END,
                x_expand: true,
                y_expand: true,
            }));
        }
        box.add_child(iconBin);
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
        if (this._popup === popup)
            this._popup = null;
        if (popup.menu.isOpen)
            popup.menu.close(BoxPointer.PopupAnimation.NONE);
        Main.overview.disconnectObject(popup.menu);
        popup.manager.removeMenu(popup.menu);
        popup.menu.destroy();
    }
}
