import type { MemoryEvent } from "../shared/schemas.js";

type Listener = (event: MemoryEvent) => void;

export class MemoryEventBus {
  private readonly listeners = new Set<Listener>();

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: MemoryEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        console.error("[project-memory] event listener failed", error);
      }
    }
  }
}
