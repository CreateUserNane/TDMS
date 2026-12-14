import { Component, effect, inject, OnDestroy } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { TdmsService } from './tdms.service';

@Component({ selector: 'app-root', imports: [RouterLink, RouterLinkActive, RouterOutlet], templateUrl: './app.html', styleUrl: './app.css' })
export class App implements OnDestroy {
  readonly tdms = inject(TdmsService);
  private dismissTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly progressEffect = effect(() => {
    const progress = this.tdms.scanProgress();
    if (this.dismissTimer) clearTimeout(this.dismissTimer);
    this.dismissTimer = progress && (progress.phase === 'complete' || progress.phase === 'failed')
      ? setTimeout(() => this.dismissScanProgress(), 5000)
      : null;
  });
  sidebarCollapsed = false;
  toggleSidebar(): void { this.sidebarCollapsed = !this.sidebarCollapsed; }
  get scanProgress() {
    const progress=this.tdms.scanProgress();
    return progress ? { message:progress.message, percent:progress.percent, failed:progress.phase==='failed', complete:progress.phase==='complete' } : null;
  }
  dismissScanProgress(): void { this.tdms.clearScanProgress(); }
  ngOnDestroy(): void { if (this.dismissTimer) clearTimeout(this.dismissTimer); }
  readonly navigation = [
    { label: 'Dashboard', path: '/dashboard', icon: 'home' },
    { label: 'Documents', path: '/documents', icon: 'file' },
    { label: 'Upload Document', path: '/upload', icon: 'upload' },
    { label: 'Folders & Scanning', path: '/folders', icon: 'folder' },
    { label: 'Review Information', path: '/review', icon: 'check' },
  ];
}
