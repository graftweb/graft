import { Injectable, inject } from '@angular/core';
import { Router } from '@angular/router';
import { defineGraftElement } from '@graftweb/host/element';
import type { HostHistoryAdapter } from '@graftweb/host/bind';
// @ts-ignore: plain JavaScript shared by every host page
import { rb, record, startHost } from '../../../shared/rb.js';
import { angularHistoryAdapter } from './adapter';

/** The page's host and history adapter, and <graft-app> elements made with them. */
@Injectable({ providedIn: 'root' })
export class Bindings {
  readonly adapter: HostHistoryAdapter = angularHistoryAdapter(inject(Router));
  readonly ready: Promise<unknown> = startHost().then((host: unknown) => defineGraftElement(host as never));

  constructor() {
    this.adapter.listen(record);
  }

  /** A bound <graft-app> in el: its attributes and adapter set before it is in the document, so it mounts bound. */
  async mount(el: HTMLElement, attrs: Record<string, string>): Promise<void> {
    await this.ready;
    const app = document.createElement('graft-app') as HTMLElement & { adapter?: HostHistoryAdapter };
    for (const [k, v] of Object.entries(attrs)) app.setAttribute(k, v);
    app.style.height = '160px';
    app.adapter = this.adapter;
    el.append(app);
  }

  get rb(): { mounts: number; block: boolean; blocked: number } {
    return rb();
  }
}
