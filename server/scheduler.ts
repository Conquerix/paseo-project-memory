import type { CuratorSchedule } from "../shared/schemas.js";
import type { MemoryCurator } from "./curator.js";
import type { WikiStore } from "./wiki-store.js";

function matchesCronField(field: string, value: number): boolean {
  const trimmed = field.trim();
  if (trimmed === "*") return true;
  for (const part of trimmed.split(",")) {
    if (part === "*") return true;
    if (part.startsWith("*/")) {
      const step = Number.parseInt(part.slice(2), 10);
      if (Number.isFinite(step) && step > 0 && value % step === 0) return true;
    } else {
      const num = Number.parseInt(part, 10);
      if (Number.isFinite(num) && num === value) return true;
    }
  }
  return false;
}

export function matchesBasicCronUtc(cron: string, now: Date): boolean {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const [min, hour, dom, mon, dow] = parts as [string, string, string, string, string];
  return (
    matchesCronField(min, now.getUTCMinutes()) &&
    matchesCronField(hour, now.getUTCHours()) &&
    matchesCronField(dom, now.getUTCDate()) &&
    matchesCronField(mon, now.getUTCMonth() + 1) &&
    matchesCronField(dow, now.getUTCDay())
  );
}

export function isCuratorDue(schedule: CuratorSchedule, now: Date): boolean {
  if (!schedule.enabled) return false;

  const lastMs = schedule.lastRunAt ? Date.parse(schedule.lastRunAt) : 0;
  const hasValidLast = Number.isFinite(lastMs) && lastMs > 0;
  const elapsedMs = hasValidLast ? now.getTime() - lastMs : Number.POSITIVE_INFINITY;

  switch (schedule.cadence) {
    case "every_6h":
      return elapsedMs >= 6 * 3_600_000;
    case "every_12h":
      return elapsedMs >= 12 * 3_600_000;
    case "daily": {
      if (now.getUTCHours() < schedule.hourUtc) return false;
      if (!hasValidLast) return true;
      const lastDate = new Date(lastMs);
      const sameUtcDay =
        lastDate.getUTCFullYear() === now.getUTCFullYear() &&
        lastDate.getUTCMonth() === now.getUTCMonth() &&
        lastDate.getUTCDate() === now.getUTCDate();
      return !sameUtcDay;
    }
    case "weekly": {
      if (now.getUTCDay() !== schedule.weekdayUtc) return false;
      if (now.getUTCHours() < schedule.hourUtc) return false;
      return elapsedMs >= 6 * 86_400_000;
    }
    case "custom_cron": {
      if (!schedule.cron) return false;
      if (elapsedMs < 55_000) return false;
      return matchesBasicCronUtc(schedule.cron, now);
    }
  }
}

export class CuratorScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(
    private readonly wikiStore: WikiStore,
    private readonly curator: MemoryCurator,
  ) {}

  start(intervalMs = 60_000): () => void {
    this.stop();
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    return () => this.stop();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(now = new Date()): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const projectIds = await this.wikiStore.listStoredProjectIds();
      for (const projectId of projectIds) {
        try {
          const config = await this.wikiStore.readProjectConfig(projectId);
          if (isCuratorDue(config.curator, now)) {
            await this.curator.runCurator(projectId, "scheduled");
          }
        } catch (err) {
          console.error(`[project-memory] scheduled curator error for ${projectId}`, err);
        }
      }
    } finally {
      this.ticking = false;
    }
  }
}
