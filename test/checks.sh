#!/bin/bash
# Checks run against the nested shell. Sourced by headless-inner.sh.
SHOTS="${SHOTS:-$WORK/shots}"
mkdir -p "$SHOTS"
shot() {
    timeout 15 gdbus call --session --dest org.gnome.Shell.Screenshot --object-path /org/gnome/Shell/Screenshot \
        --method org.gnome.Shell.Screenshot.Screenshot false false "$SHOTS/$1.png" 2>&1 | head -1
}
show() { echo "== $1"; eval_js "$2"; }

show "extension state (1 = enabled)" "Main.extensionManager.lookup('$UUID').state"
show "extension error" "String(Main.extensionManager.lookup('$UUID').error)"
show "desktop file" "GLib.file_test(GLib.get_user_data_dir()+'/applications/covey-folder-testfold.desktop', GLib.FileTest.EXISTS)"
sleep 2
DOCK="Main.uiGroup.get_children().find(a=>a.name==='dashtodockContainer')"
FICON="$DOCK.dash._box.get_children().map(c=>c.child).find(i=>i?._covey)"
show "dock apps" "$DOCK.dash._box.get_children().map(c=>c.child?.app?.get_id()).join(' ')"
show "folder icon (default: theme folder)" "(() => { const i=$FICON; return i ? i._covey.folderId + ' ' + i.icon.icon.constructor.name + ' ' + i.icon.icon.gicon?.to_string() : 'none'; })()"
show "folders hidden from search" "(async () => { const p=Main.overview.searchController._searchResults._providers.find(p=>p.id==='applications'); const r=await p.getInitialResultSet(['tools'], null); return r.join(','); })()"
sleep 1
shot dock
show "open popup" "(() => { const i=$FICON; i.activate(1); return 'ok'; })()"
sleep 1
show "popup open" "(() => { const e=Main.extensionManager.lookup('$UUID').stateObj; const p=e._popup; return p ? p.menu.isOpen + ' ' + p.menu.actor.visible : 'no popup'; })()"
shot popup
show "close popup" "(() => { const i=$FICON; i.activate(1); return 'ok'; })()"
sleep 1
show "popup closed" "String(Main.extensionManager.lookup('$UUID').stateObj._popup)"
echo "##### folder with an open app (its height once overflowed)"
show "launch calculator" "(() => { Shell.AppSystem.get_default().lookup_app('org.gnome.Calculator.desktop').activate(); return 'ok'; })()"
sleep 4
show "open folder" "(() => { $FICON.activate(1); return 'ok'; })()"
sleep 1
show "popup height (must be under 800)" "(() => { const m=Main.extensionManager.lookup('$UUID').stateObj._popup?.menu; return m ? Math.round(m.actor.height) + ' dock held=' + $DOCK.dash.requiresVisibility : 'none'; })()"
show "close" "(() => { Main.extensionManager.lookup('$UUID').stateObj._popup.menu.close(); return 'ok'; })()"
sleep 1
show "dock released" "String($DOCK.dash.requiresVisibility)"
show "drop highlight" "(() => { const e=Main.extensionManager.lookup('$UUID').stateObj; const i=$FICON; const app=Shell.AppSystem.get_default().lookup_app('org.gnome.Characters.desktop'); const r=i.handleDragOver({app}); const on=i.has_style_pseudo_class('drop'); e._highlight(null); return r + ' highlighted=' + on + ' after=' + i.has_style_pseudo_class('drop'); })()"
# Drop Settings onto the folder.
gsettings set org.gnome.shell.extensions.covey folders '[{"id":"testfold","name":"Tools","icon":"previews","apps":["org.gnome.Nautilus.desktop","org.gnome.Ptyxis.desktop","org.gnome.Calculator.desktop"]}]'
sleep 1.5
show "previews icon" "(() => { const i=$FICON; return i.icon.icon.style_class + ' cells=' + i.icon.icon.get_first_child()?.get_n_children(); })()"
shot previews
gsettings set org.gnome.shell.extensions.covey folders '[{"id":"testfold","name":"Tools","icon":"applications-games","apps":["org.gnome.Nautilus.desktop","org.gnome.Ptyxis.desktop","org.gnome.Calculator.desktop"]}]'
sleep 1.5
show "custom icon" "(() => { const i=$FICON; return i.icon.icon.gicon?.to_string(); })()"
echo "== desktop Icon= $(grep ^Icon= $HOME/.local/share/applications/covey-folder-testfold.desktop)"
show "drop app" "(() => { const i=$FICON; const app=Shell.AppSystem.get_default().lookup_app('org.gnome.Settings.desktop'); const ok=i.handleDragOver({app}); return ok + ' ' + i.acceptDrop({app}); })()"
sleep 2
echo "== folders: $(gsettings get org.gnome.shell.extensions.covey folders)"
echo "== favorites: $(gsettings get org.gnome.shell favorite-apps)"
show "icon kids after drop" "(() => { const i=$FICON; return i ? i.icon.icon.get_n_children()+' '+i.icon.icon.get_first_child()?.get_n_children() : 'none'; })()"
show "disable" "(() => { Main.extensionManager.disableExtension('$UUID'); return 'ok'; })()"
sleep 1
show "restored" "$DOCK.dash._box.get_children().map(c=>c.child).filter(i=>i?.app?.get_id()?.startsWith('covey-folder')).map(i=>!!i._covey + ' ' + i.icon.icon.constructor.name).join(',')"
show "re-enable" "(() => { Main.extensionManager.enableExtension('$UUID'); return 'ok'; })()"
sleep 2
show "patched again" "String(!!($FICON))"
