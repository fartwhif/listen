import { Component, ChangeDetectionStrategy } from '@angular/core';
import { RouterOutlet } from '@angular/router';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [RouterOutlet],
  template: '<router-outlet />',
  // Angular 22 defaults an undeclared component to OnPush; Eager keeps the
  // always-check behavior this app has run on since Angular 21.
  changeDetection: ChangeDetectionStrategy.Eager,
  styles: ['app-root { display: block; min-height: 100vh; }']
})
export class RootComponent {}
