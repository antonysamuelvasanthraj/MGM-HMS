import {setting} from './store.js';
export const paperOnly=()=>setting('hospital_mode')==='paper'||(!['hybrid','paperless'].includes(setting('hospital_mode'))&&setting('workflow_doctor')==='manual');
const digitalScreens=new Set(['/vitals-queue','/doctor-queue','/follow-up','/display-queue','/visit-tracking','/consultation','/doctor-consultation','/consultation-history','/nursing','/icu','/partograph','/counselling']);
export const paperScreenBlocked=route=>paperOnly()&&digitalScreens.has(route);
/** The hospital's way of working as the screens read it. When it is no longer what an open screen was drawn with, the screen is drawn again (main.js). */
export const modeKey=()=>['hospital_mode','workflow_doctor','workflow_pharmacy','workflow_lab'].map(k=>setting(k,'')).join('|');
export const MODE_WORDS={paper:'Paper',paperless:'Paperless',hybrid:'Hybrid (paper and electronic)'};
