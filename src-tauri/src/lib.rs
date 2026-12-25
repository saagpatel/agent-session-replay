//! Tauri desktop shell for Agent Session Replay.
//!
//! The viewer parses and renders transcripts in the webview, and nothing ever leaves the machine. The
//! Rust side adds one thing the webview cannot do: read-only questions about a git project the person
//! picked, to tell which edits of a session landed. See `project`.

mod project;

use std::sync::Mutex;

use tauri_plugin_dialog::DialogExt;

/// The project picked in this window's lifetime. Never saved.
#[derive(Default)]
struct Chosen(Mutex<Option<project::Project>>);

/// Asks for a folder in a native dialog. Returns None when the person closes it.
#[tauri::command]
async fn choose_project(app: tauri::AppHandle, chosen: tauri::State<'_, Chosen>) -> Result<Option<project::Project>, String> {
    let Some(folder) = app.dialog().file().set_title("Choose the project this session worked on").blocking_pick_folder() else {
        return Ok(None);
    };
    let project = project::open(&folder.into_path().map_err(|error| error.to_string())?)?;
    *chosen.0.lock().map_err(|error| error.to_string())? = Some(project.clone());
    Ok(Some(project))
}

/// Answers a fixed question about the picked project, and about no other folder.
#[tauri::command]
async fn read_project(question: project::Question, chosen: tauri::State<'_, Chosen>) -> Result<project::Answer, String> {
    let project = chosen.0.lock().map_err(|error| error.to_string())?.clone();
    project::answer(&project.ok_or("Choose a project first.")?, &question)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Chosen::default())
        .invoke_handler(tauri::generate_handler![choose_project, read_project])
        .run(tauri::generate_context!())
        .expect("error while running Agent Session Replay");
}
