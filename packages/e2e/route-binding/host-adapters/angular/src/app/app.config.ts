import { ApplicationConfig, provideBrowserGlobalErrorListeners } from '@angular/core';
import { provideRouter, withRouterConfig } from '@angular/router';
import { routes } from './app.routes';

// "computed": with the default ("replace"), a back a guard cancelled rewrites the target entry and its graft state.
export const appConfig: ApplicationConfig = {
  providers: [provideBrowserGlobalErrorListeners(), provideRouter(routes, withRouterConfig({ canceledNavigationResolution: 'computed' }))],
};
