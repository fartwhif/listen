import { ApplicationConfig, provideBrowserGlobalErrorListeners } from '@angular/core';
import { provideRouter } from '@angular/router';
import { provideHttpClient, withXhr } from '@angular/common/http';

import { routes } from './app.routes';

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideRouter(routes),
    // Angular 22 flipped provideHttpClient()'s default transport to FetchBackend;
    // withXhr() keeps the XHR backend this app's timeouts and uploads rely on.
    provideHttpClient(withXhr())
  ]
};
