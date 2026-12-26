import { Component, ElementRef, ViewChild, AfterViewInit, inject } from '@angular/core';
import { Routes, RouterOutlet, RouterLink, Router } from '@angular/router';
import { lab } from './lab';

@Component({ selector: 'lab-page', template: '<p id="page">page</p>' })
export class ProductsPage {
  constructor() { const L = lab(); L.pageMounts = (L.pageMounts ?? 0) + 1; }
}

@Component({
  selector: 'lab-products',
  imports: [RouterOutlet, RouterLink],
  template: '<nav><a id="host-link" routerLink="/products/9">host link</a></nav><iframe #frame src="about:blank" title="app"></iframe><router-outlet />',
})
export class ProductsLayout implements AfterViewInit {
  @ViewChild('frame') frame!: ElementRef<HTMLIFrameElement>;
  ngAfterViewInit() {
    const L = lab();
    L.mounts++;
    const el = this.frame.nativeElement as any;
    if (!el.__labTag) { el.__labTag = Math.random().toString(36).slice(2); L.frames.push(el.__labTag); }
  }
}

@Component({ selector: 'lab-other', template: '<p>other</p>' })
export class Other {}

export const routes: Routes = [
  {
    path: 'products',
    component: ProductsLayout,
    children: [{ path: '**', component: ProductsPage, canDeactivate: [() => !lab().block], runGuardsAndResolvers: 'always' }],
  },
  { path: '**', component: Other },
];
