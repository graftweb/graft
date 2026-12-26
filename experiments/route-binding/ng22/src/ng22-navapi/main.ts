import "zone.js";
import "@angular/compiler";
import { Component, inject } from "@angular/core";
import { bootstrapApplication } from "@angular/platform-browser";
import { provideRouter, RouterLink, RouterOutlet, Router, withInMemoryScrolling, withRouterConfig, withExperimentalPlatformNavigation } from "@angular/router";
import { Location } from "@angular/common";
@Component({ selector: "p-page", standalone: true, template: "<p>page</p>" }) class Page {}
@Component({ selector: "p-long", standalone: true, imports: [RouterLink], template: '<div><div class="tall"></div><a id="long-to-a" routerLink="/a">a</a></div>' }) class Long {}
@Component({ selector: "app-root", standalone: true, imports: [RouterLink, RouterOutlet], template:
  '<nav><a id="to-home" routerLink="/">home</a><a id="to-a" routerLink="/a">a</a><a id="to-b" routerLink="/b">b</a><a id="to-item" routerLink="/items/2" [queryParams]="{tab: \'x\'}">item2</a><a id="to-guard" routerLink="/guard">guard</a><a id="to-long" routerLink="/long">long</a>' +
  '<button id="back" (click)="back()">back</button><button id="replace-b" (click)="replaceB()">replace b</button></nav><p id="where">{{ url() }}</p><router-outlet></router-outlet>' })
class Root {
  router = inject(Router); loc = inject(Location);
  url() { return this.router.url; }
  back() { this.loc.back(); }
  replaceB() { this.router.navigateByUrl("/b", { replaceUrl: true }); }
}
const guard = () => !!(window as any).__allow;
bootstrapApplication(Root, { providers: [provideRouter([
  { path: "", component: Page }, { path: "a", component: Page }, { path: "b", component: Page }, { path: "items/:id", component: Page },
  { path: "guard", component: Page, canDeactivate: [guard] }, { path: "long", component: Long } ],
  withInMemoryScrolling({ scrollPositionRestoration: "enabled" }), withRouterConfig({ canceledNavigationResolution: "computed" }), withExperimentalPlatformNavigation())] });
