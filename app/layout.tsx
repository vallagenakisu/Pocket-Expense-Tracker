import type { Metadata, Viewport } from 'next';
import '@fontsource-variable/dm-sans';
import '@fontsource-variable/manrope';
import './globals.css';
import './budget/budget.css';
export const metadata: Metadata = { title: 'Pocket · Your money, in view', description: 'A thoughtful little space for your everyday spending.', applicationName: 'Pocket', manifest: '/manifest.webmanifest', appleWebApp: { capable: true, statusBarStyle: 'default', title: 'Pocket' }, icons: { apple: '/icon.svg' } };
export const viewport: Viewport = { themeColor: '#0b1018', width: 'device-width', initialScale: 1, maximumScale: 1 };
// Apply the saved theme before the first paint, so a light-theme phone never flashes dark.
const themeScript = `try{var t=JSON.parse(localStorage.getItem('pocket-theme'));if(t==='light'||t==='dark')document.documentElement.dataset.theme=t}catch(e){}`;
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head><script dangerouslySetInnerHTML={{ __html: themeScript }} /></head>
      <body>{children}</body>
    </html>
  );
}
