import { ApplicationConfig, provideBrowserGlobalErrorListeners } from '@angular/core';
import { provideRouter, withRouterConfig } from '@angular/router';
import { routes } from './app.routes';

const q = new URLSearchParams(location.search).get('cnr');
if (q) sessionStorage.setItem('cnr', q);
const cnr = (sessionStorage.getItem('cnr') ?? 'replace') as 'replace' | 'computed';

export const appConfig: ApplicationConfig = {
  providers: [provideBrowserGlobalErrorListeners(), provideRouter(routes, withRouterConfig({ canceledNavigationResolution: cnr }))],
};
