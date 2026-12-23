import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { DesktopBridge } from '@earshot/desktop';
import { App } from './App.tsx';
import { connect } from './client.ts';
import '@fontsource-variable/geist-mono';
import '@fontsource-variable/hanken-grotesk';
import './index.css';

declare global {
    interface Window {
        /** Missing when the page is opened in a normal browser. */
        desktop?: DesktopBridge;
    }
}

const { desktop } = window;
if (desktop) connect(desktop.token);

createRoot(document.getElementById('root')!).render(
    <StrictMode>{desktop ? <App /> : <p>This page only works in the desktop app. Start it with "npm run dev".</p>}</StrictMode>
);
