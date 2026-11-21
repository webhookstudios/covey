# Covey

*Part of the Sedge family of webhookstudios apps.*

Group apps into folders on the Ubuntu dock. A folder sits in the dock like any app. Click it and a grid of its apps opens beside it.

Covey does not replace the dock. It works with the dock that Ubuntu already ships (`ubuntu-dock@ubuntu.com`), including when it is restyled with [Shore](https://github.com/webhookstudios/shore), so pinning, dragging and right-click menus work as before.

![An open folder in the dock](docs/screenshots/open-folder.png)

| | |
|---|---|
| ![Settings](docs/screenshots/settings.png) | ![Choosing a folder icon](docs/screenshots/icon-picker.png) |

The screenshots were taken in a test session on Ubuntu 26.04 with GNOME Shell 50.1.

## What it does

- **Folders in the dock.** Make as many as you like and drag them along the dock like any app.
- **Open with a click.** The folder's apps open in a grid beside the dock. Click one to open it or switch to it. Middle-click or Ctrl+click opens a new window.
- **Drop to add.** Drop an app from the dock or the app grid onto a folder to put it inside.
- **A tidier dock.** An app put in a folder leaves the dock, and comes back next to the folder when you take it out. You can turn this off.
- **Your own icon.** By default each folder shows a folder icon. You can switch it to a grid of the apps inside, pick from a set of icons, or use your own PNG or SVG.
- **Settings.** Rename folders, put their apps in order, hide a folder from the dock, and choose columns, icon size, app names and dots for open apps. Right-click a folder and choose **Edit Folder** to go straight to it.

## Requirements

- Ubuntu 26.04 with GNOME Shell 50
- The Ubuntu dock, which is installed and on by default

## Install

Download the `.deb` from the latest release and install it:

```bash
sudo apt install ./covey_1.0.2_all.deb
```

Log out and back in, then open **Covey** from the apps menu.

To install for your user only, without the package:

```bash
./install.sh
```

## How it works

Each folder is a small launcher file (`~/.local/share/applications/covey-folder-<id>.desktop`) that the dock pins like any app. Covey finds those icons in the dock, draws the folder icon and opens the folder when it is clicked. Folders are kept out of search. If Covey is turned off, the folders stay in the dock and open in a small window instead.

## Building

```bash
./build-deb.sh   # dist/covey_<version>_all.deb
./pack.sh        # dist/covey@webhookstudios.github.io.shell-extension.zip
test/headless.sh # runs the extension in a test GNOME Shell and checks it
```

## License

GPL-2.0-or-later. The bundled Young Serif and Public Sans fonts are under the SIL Open Font License.
