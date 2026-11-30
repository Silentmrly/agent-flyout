import React from 'react';
import { createRoot } from 'react-dom/client';
import './styles/win11.css';

// Register all built-in WidgetModules
import './modules/overview';
import './modules/collab';
import './modules/launcher';
import './modules/mcpSwitchboard';
import './modules/gitGlance';
import './modules/netHealth';

import { App } from './App';

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
