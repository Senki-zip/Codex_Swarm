import fs from "node:fs";
import path from "node:path";
import { getCodexHome } from "./paths.js";
import { CodexModelInfo } from "./types.js";

interface RawModelEntry {
  slug?: string;
  display_name?: string;
  description?: string;
  visibility?: string;
  priority?: number;
  default_reasoning_level?: string;
  supported_reasoning_levels?: Array<{ effort?: string }>;
}

interface RawModelsCache {
  models?: RawModelEntry[];
}

export function loadCodexModels(includeAll = false): CodexModelInfo[] {
  const cachePath = path.join(getCodexHome(), "models_cache.json");
  if (!fs.existsSync(cachePath)) {
    return [];
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8")) as RawModelsCache;
    const raw = Array.isArray(parsed.models) ? parsed.models : [];
    const mapped: CodexModelInfo[] = raw
      .filter((m): m is RawModelEntry & { slug: string } => typeof m.slug === "string" && m.slug.length > 0)
      .map((m) => ({
        slug: m.slug,
        displayName: m.display_name || m.slug,
        description: m.description || "",
        visibility: m.visibility || "list",
        priority: typeof m.priority === "number" ? m.priority : 999,
        defaultReasoningLevel: m.default_reasoning_level,
        supportedReasoningLevels: Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels
              .map((l) => l.effort)
              .filter((e): e is string => typeof e === "string")
          : undefined,
        suggested: (m.visibility || "list") === "list",
      }))
      .sort((a, b) => a.priority - b.priority);

    return includeAll ? mapped : mapped.filter((m) => m.suggested);
  } catch {
    return [];
  }
}

export function resolveModelSlug(input: string): {
  slug: string;
  displayName: string;
  matchedCache: boolean;
} {
  const trimmed = input.trim();
  const all = loadCodexModels(true);
  const lower = trimmed.toLowerCase();

  const exactSlug = all.find((m) => m.slug.toLowerCase() === lower);
  if (exactSlug) {
    return { slug: exactSlug.slug, displayName: exactSlug.displayName, matchedCache: true };
  }
  const exactDisplay = all.find((m) => m.displayName.toLowerCase() === lower);
  if (exactDisplay) {
    return { slug: exactDisplay.slug, displayName: exactDisplay.displayName, matchedCache: true };
  }
  // Allow user-specified custom/provider model slugs even if not in models_cache.json
  return { slug: trimmed, displayName: trimmed, matchedCache: false };
}

export function detectDefaultCodexModel(): string | null {
  const configPath = path.join(getCodexHome(), "config.toml");
  if (fs.existsSync(configPath)) {
    try {
      const text = fs.readFileSync(configPath, "utf8");
      const match = text.match(/^\s*model\s*=\s*"([^"]+)"/m);
      if (match?.[1]) return match[1];
    } catch {
      // ignore
    }
  }
  const suggested = loadCodexModels(false);
  return suggested[0]?.slug ?? null;
}

export function findLatestCodexSessionId(): string | null {
  const indexPath = path.join(getCodexHome(), "session_index.jsonl");
  if (!fs.existsSync(indexPath)) return null;
  try {
    const lines = fs
      .readFileSync(indexPath, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const entry = JSON.parse(lines[i]) as { id?: string };
        if (entry.id) return entry.id;
      } catch {
        // skip
      }
    }
  } catch {
    // ignore
  }
  return null;
}
