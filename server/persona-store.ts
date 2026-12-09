import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_PERSONAS } from "../shared/constants.js";
import type { Persona } from "../shared/schemas.js";
import { parsePersonaMarkdown, serializePersonaMarkdown } from "./frontmatter.js";
import { PluginPaths, validateSafeId } from "./paths.js";
import { writeFileAtomic } from "./wiki-store.js";

export class PersonaStore {
  private seeded = false;

  constructor(private readonly paths: PluginPaths) {}

  async ensureSeeded(): Promise<void> {
    const dir = this.paths.personasDir();
    await mkdir(dir, { recursive: true });
    if (this.seeded) return;

    const entries = await readdir(dir, { withFileTypes: true });
    const hasPersonas = entries.some((e) => e.isFile() && e.name.endsWith(".md"));
    if (!hasPersonas) {
      const now = new Date().toISOString();
      for (const seed of DEFAULT_PERSONAS) {
        const persona: Persona = {
          id: seed.id,
          name: seed.name,
          description: seed.description,
          instructions: seed.instructions,
          builtIn: true,
          updatedAt: now,
        };
        await writeFileAtomic(this.paths.personaFile(seed.id), serializePersonaMarkdown(persona));
      }
    }
    this.seeded = true;
  }

  async listPersonas(): Promise<Persona[]> {
    await this.ensureSeeded();
    const dir = this.paths.personasDir();
    const entries = await readdir(dir, { withFileTypes: true });
    const personas: Persona[] = [];

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const fallbackId = entry.name.slice(0, -3).toLowerCase();
      const raw = await readFile(path.join(dir, entry.name), "utf8");
      personas.push(parsePersonaMarkdown(raw, fallbackId));
    }

    personas.sort((a, b) => a.name.localeCompare(b.name));
    return personas;
  }

  async getPersona(id: string): Promise<Persona | null> {
    await this.ensureSeeded();
    try {
      const file = this.paths.personaFile(id);
      const raw = await readFile(file, "utf8");
      return parsePersonaMarkdown(raw, id.trim().toLowerCase());
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      return null;
    }
  }

  async savePersona(input: {
    id: string;
    name: string;
    description: string;
    instructions: string;
  }): Promise<Persona> {
    await this.ensureSeeded();
    const safeId = validateSafeId(input.id.trim().toLowerCase(), "persona id");
    const existing = await this.getPersona(safeId);
    const persona: Persona = {
      id: safeId,
      name: input.name.trim(),
      description: input.description.trim(),
      instructions: input.instructions,
      builtIn: existing?.builtIn ?? false,
      updatedAt: new Date().toISOString(),
    };
    await writeFileAtomic(this.paths.personaFile(safeId), serializePersonaMarkdown(persona));
    return persona;
  }

  async deletePersona(id: string): Promise<boolean> {
    await this.ensureSeeded();
    const file = this.paths.personaFile(id);
    try {
      await rm(file, { force: false });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return false;
      }
      throw err;
    }
  }
}
