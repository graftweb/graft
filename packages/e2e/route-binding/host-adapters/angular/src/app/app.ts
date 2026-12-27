import { AfterViewInit, Component, ElementRef, ViewChild, inject } from '@angular/core';
import { RouterLink, RouterOutlet } from '@angular/router';
import { Bindings } from './bindings';

@Component({
  imports: [RouterOutlet, RouterLink],
  selector: 'app-root',
  template: '<nav><a id="host-link" routerLink="/products/9">host link</a> <a id="leave" routerLink="/other">leave</a></nav><main><router-outlet /></main><aside #side></aside>',
})
export class App implements AfterViewInit {
  @ViewChild('side') side!: ElementRef<HTMLElement>;
  #b = inject(Bindings);
  ngAfterViewInit() {
    void this.#b.mount(this.side.nativeElement, { 'app-id': 'com.e2e.ha.panel', title: 'panel', 'bind-param': 'panel' });
  }
}
