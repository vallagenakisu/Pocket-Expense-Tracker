import type { Metadata, Viewport } from 'next';
import '@fontsource-variable/dm-sans';
import '@fontsource-variable/manrope';
import './globals.css';
export const metadata: Metadata = { title: 'Pocket · Your money, in view', description: 'A thoughtful little space for your everyday spending.', applicationName: 'Pocket', manifest: '/manifest.webmanifest', appleWebApp: { capable: true, statusBarStyle: 'default', title: 'Pocket' }, icons: { apple: '/icon.svg' } };
export const viewport: Viewport = { themeColor: '#f7f7f3', width: 'device-width', initialScale: 1, maximumScale: 1 };
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) { return <html lang="en"><body>{children}</body></html>; }
