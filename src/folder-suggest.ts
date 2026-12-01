import { AbstractInputSuggest, App, TFolder } from "obsidian";

/** Type-ahead for vault folders: every word typed must appear in the path, in any order. */
export class FolderSuggest extends AbstractInputSuggest<string> {
  constructor(app: App, private readonly inputEl: HTMLInputElement) {
    super(app, inputEl);
    this.limit = 50;
  }

  protected getSuggestions(query: string): string[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const matches: string[] = [];
    for (const f of this.app.vault.getAllLoadedFiles()) {
      if (!(f instanceof TFolder) || f.isRoot()) continue;
      const path = f.path.toLowerCase();
      if (words.every((w) => path.includes(w))) matches.push(f.path);
    }
    // Shallow folders first, then alphabetical.
    return matches.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  }

  renderSuggestion(path: string, el: HTMLElement): void {
    el.setText(path);
  }

  selectSuggestion(path: string): void {
    this.setValue(path);
    this.inputEl.dispatchEvent(new Event("input"));
    this.close();
  }
}
