// Tiny JSON store for app state that isn't Claude Code's own (recent folders).

import fs from "node:fs";
import path from "node:path";

export class Store {
  constructor(dataDir) {
    this.file = path.join(dataDir, "state.json");
    fs.mkdirSync(dataDir, { recursive: true });
    try {
      this.data = JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch {
      this.data = {};
    }
    this.data.recentFolders ??= [];
  }

  #save() {
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
  }

  get recentFolders() {
    return this.data.recentFolders;
  }

  touchFolder(p) {
    this.data.recentFolders = [p, ...this.data.recentFolders.filter((f) => f !== p)].slice(0, 12);
    this.data.lastFolder = p;
    this.#save();
  }

  get lastFolder() {
    return this.data.lastFolder ?? null;
  }
}
