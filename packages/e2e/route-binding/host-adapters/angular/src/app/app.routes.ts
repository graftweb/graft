import { Component, ElementRef, ViewChild, AfterViewInit, inject } from '@angular/core';
import { Routes, RouterOutlet } from '@angular/router';
import { Bindings } from './bindings';

@Component({ selector: 'ha-page', template: '' })
export class ProductsPage {}

@Component({
  selector: 'ha-products',
  imports: [RouterOutlet],
  template: '<div #slot></div><router-outlet />',
})
export class ProductsLayout implements AfterViewInit {
  @ViewChild('slot') slot!: ElementRef<HTMLElement>;
  #b = inject(Bindings);
  ngAfterViewInit() {
    this.#b.rb.mounts++;
    void this.#b.mount(this.slot.nativeElement, { 'app-id': 'com.e2e.ha.products', title: 'products', 'keep-alive': '', 'bind-path': '/products', 'bind-host-params': 'lang' });
  }
}

@Component({ selector: 'ha-other', template: '<p>other</p>' })
export class Other {}

/** The page's guard: leaving a products route while blocked is refused. */
const guard = () => {
  const L = inject(Bindings).rb;
  if (!L.block) return true;
  L.blocked++;
  return false;
};

export const routes: Routes = [
  { path: 'products', component: ProductsLayout, children: [{ path: '**', component: ProductsPage, canDeactivate: [guard], runGuardsAndResolvers: 'always' }] },
  { path: '**', component: Other },
];
