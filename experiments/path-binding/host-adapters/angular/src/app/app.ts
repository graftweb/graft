import { Component, inject } from '@angular/core';
import { Router, RouterOutlet } from '@angular/router';
import { angularAdapter } from './adapter';
import { lab } from './lab';

@Component({ imports: [RouterOutlet], selector: 'app-root', template: '<router-outlet />' })
export class App {
  constructor() {
    const L = lab();
    L.adapter = angularAdapter(inject(Router));
    L.adapter.listen((l: any, kind: string) => L.events.push({ kind, url: l.pathname + l.search + l.hash, state: l.state ?? null }));
  }
}
