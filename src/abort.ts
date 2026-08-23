interface ActiveRequest {
  controller: AbortController;
  conversationId: number;
  taskId: string;
  stage: string;
  startedAt: number;
}

export class AbortManager {
  private readonly active = new Map<string, ActiveRequest>();

  register(jid: string, conversationId: number, taskId: string): AbortController {
    const previous = this.active.get(jid);
    previous?.controller.abort('Replaced by a newer request');
    const controller = new AbortController();
    this.active.set(jid, { controller, conversationId, taskId, stage: 'Thinking', startedAt: Date.now() });
    return controller;
  }

  updateStage(jid: string, stage: string): void {
    const request = this.active.get(jid);
    if (request) request.stage = stage;
  }

  stop(jid: string): boolean {
    const request = this.active.get(jid);
    if (!request) return false;
    request.controller.abort('Stopped by user');
    return true;
  }

  stopTask(jid: string, taskId: string): boolean {
    const request = this.active.get(jid);
    if (!request || request.taskId !== taskId) return false;
    request.controller.abort('Stopped by user');
    return true;
  }

  current(jid: string): Omit<ActiveRequest, 'controller'> | undefined {
    const request = this.active.get(jid);
    return request ? {
      conversationId: request.conversationId, taskId: request.taskId,
      stage: request.stage, startedAt: request.startedAt,
    } : undefined;
  }

  stopAll(reason = 'Service is restarting'): number {
    let stopped = 0;
    for (const request of this.active.values()) {
      if (!request.controller.signal.aborted) {
        request.controller.abort(reason);
        stopped += 1;
      }
    }
    return stopped;
  }

  clear(jid: string, controller: AbortController): void {
    if (this.active.get(jid)?.controller === controller) this.active.delete(jid);
  }
}
