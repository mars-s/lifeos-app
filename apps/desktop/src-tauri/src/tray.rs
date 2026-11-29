use std::time::SystemTime;

use tauri::{
    AppHandle, Manager, Wry,
    menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
};

use crate::things_sync::{Bridge, Status};

const SYNC_NOW: &str = "sync-now";
const OPEN: &str = "open";
const WAITING_POSITION: usize = 1;

/// The menu bar item for the Things Bridge.
pub(crate) struct Tray {
    menu: Menu<Wry>,
    headline: MenuItem<Wry>,
    waiting: MenuItem<Wry>,
    waiting_shown: bool,
}

impl Tray {
    /// Puts the item in the menu bar.
    ///
    /// # Errors
    ///
    /// Returns an error if Tauri cannot build the menu or the tray icon.
    pub(crate) fn install(app: &AppHandle) -> tauri::Result<Self> {
        let headline = MenuItem::new(app, "Not synced with Things yet", false, None::<&str>)?;
        let waiting = MenuItem::new(app, "", false, None::<&str>)?;
        let menu = Menu::with_items(
            app,
            &[
                &headline,
                &PredefinedMenuItem::separator(app)?,
                &MenuItem::with_id(app, SYNC_NOW, "Sync Now", true, None::<&str>)?,
                &MenuItem::with_id(app, OPEN, "Open LifeOS", true, None::<&str>)?,
                &PredefinedMenuItem::separator(app)?,
                &PredefinedMenuItem::quit(app, Some("Quit LifeOS"))?,
            ],
        )?;
        let mut tray = TrayIconBuilder::with_id("things")
            .tooltip("LifeOS")
            .menu(&menu)
            .show_menu_on_left_click(true)
            .on_menu_event(|app, event| chosen(app, &event));
        if let Some(icon) = app.default_window_icon() {
            tray = tray.icon(icon.clone());
        }
        tray.build(app)?;
        Ok(Self {
            menu,
            headline,
            waiting,
            waiting_shown: false,
        })
    }

    /// Shows the latest Things Bridge status.
    pub(crate) fn show(&mut self, status: &Status) {
        logged(self.headline.set_text(status.headline(SystemTime::now())));
        let show_waiting = status.waiting > 0;
        if show_waiting {
            logged(
                self.waiting
                    .set_text(format!("{} waiting for Things", status.waiting)),
            );
        }
        if show_waiting != self.waiting_shown {
            logged(if show_waiting {
                self.menu.insert(&self.waiting, WAITING_POSITION)
            } else {
                self.menu.remove(&self.waiting)
            });
            self.waiting_shown = show_waiting;
        }
    }
}

/// Shows, restores and focuses the main window.
pub(crate) fn bring_forward(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    logged(window.unminimize());
    logged(window.show());
    logged(window.set_focus());
}

fn chosen(app: &AppHandle, event: &MenuEvent) {
    match event.id().as_ref() {
        SYNC_NOW => {
            if let Some(bridge) = app.try_state::<Bridge>() {
                bridge.sync_now();
            }
        }
        OPEN => bring_forward(app),
        _ => {}
    }
}

fn logged(result: tauri::Result<()>) {
    if let Err(error) = result {
        eprintln!("tray: {error}");
    }
}
