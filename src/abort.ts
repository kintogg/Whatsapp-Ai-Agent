interface ActiveRequest {
  controller: AbortController;
  conversationId: number;
  stage: string;
}

export class AbortManager {
  private readonly active = new Map<string, ActiveRequest>();

  register(jid: string, conversationId: number): AbortController {
    const previous = this.active.get(jid);
    previous?.controller.abort('Replaced by a newer request');
    const controller = new AbortController();
    this.active.set(jid, { controller, conversationId, stage: 'Thinking' });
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

  clear(jid: string, controller: AbortController): void {
    if (this.active.get(jid)?.controller === controller) this.active.delete(jid);
  }
}
