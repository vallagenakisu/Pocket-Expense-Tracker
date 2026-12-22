import type { Metadata, Viewport } from 'next';
import '@fontsource-variable/dm-sans';
import '@fontsource-variable/manrope';
import './globals.css';
import './budget/budget.css';
export const metadata: Metadata = { title: 'Pocket · Your money, in view', description: 'A thoughtful little space for your everyday spending.', applicationName: 'Pocket', manifest: '/manifest.webmanifest', appleWebApp: { capable: true, statusBarStyle: 'default', title: 'Pocket' }, icons: { apple: '/icon.svg' } };
export const viewport: Viewport = { themeColor: '#dcefdc', width: 'device-width', initialScale: 1, maximumScale: 1 };
// Apply the theme before the first paint: mint ("light") unless this device chose dark.
const themeScript = `var t='light';try{if(JSON.parse(localStorage.getItem('pocket-theme'))==='dark')t='dark'}catch(e){}document.documentElement.dataset.theme=t`;
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head><script dangerouslySetInnerHTML={{ __html: themeScript }} /></head>
      <body>{children}</body>
    </html>
  );
}
