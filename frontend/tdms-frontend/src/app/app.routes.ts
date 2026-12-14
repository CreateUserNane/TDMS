import { Routes } from '@angular/router';
import { DashboardPage, DocumentsPage, FoldersPage, PreviewPage, ReviewPage, SettingsPage, UploadPage } from './screens';

export const routes: Routes = [
  { path: '', pathMatch: 'full', redirectTo: 'dashboard' },
  { path: 'dashboard', component: DashboardPage, title: 'Dashboard · TDMS' },
  { path: 'documents', component: DocumentsPage, title: 'Documents · TDMS' },
  { path: 'documents/:id', component: PreviewPage, title: 'Document details · TDMS' },
  { path: 'upload', component: UploadPage, title: 'Upload documents · TDMS' },
  { path: 'folders', component: FoldersPage, title: 'Folders & scanning · TDMS' },
  { path: 'review', component: ReviewPage, title: 'Review information · TDMS' },
  { path: 'settings', component: SettingsPage, title: 'Settings · TDMS' },
  { path: '**', redirectTo: 'dashboard' },
];
