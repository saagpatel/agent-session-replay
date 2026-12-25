import { invoke, isTauri } from "@tauri-apps/api/core";
import type { Answer, Ask, ChosenProject } from "../core/landed/link.ts";

/** Only the desktop app can read a git project. The browser page has no way to. */
export const canReadProjects = (): boolean => isTauri();
export const chooseProject = (): Promise<ChosenProject | null> => invoke("choose_project");
export const askProject: Ask = (question) => invoke<Answer>("read_project", { question });
