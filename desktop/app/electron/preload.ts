import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { DashboardBridge, UpdateStatus } from "./contract.js";

const demoScenarios = process.argv.includes("--drawbridge-demo-scenarios");
const bridge: DashboardBridge = {
  readHome: () => ipcRenderer.invoke("dashboard:home"),
  readProjects: () => ipcRenderer.invoke("dashboard:projects"),
  readHistory: pagination => ipcRenderer.invoke("dashboard:history", pagination),
  readCommits: projectId => ipcRenderer.invoke("dashboard:commits", projectId),
  readStatus: () => ipcRenderer.invoke("dashboard:status"),
  readRank: () => ipcRenderer.invoke("dashboard:rank"),
  readDue: () => ipcRenderer.invoke("dashboard:due"),
  readGrowth: days => ipcRenderer.invoke("dashboard:growth", days),
  readMap: projectId => ipcRenderer.invoke("dashboard:map", projectId),
  readInterviewPrep: projectId => ipcRenderer.invoke("dashboard:interview-prep", projectId),
  readInterviews: () => ipcRenderer.invoke("dashboard:interviews"),
  readInterview: id => ipcRenderer.invoke("dashboard:interview", id),
  startInterview: body => ipcRenderer.invoke("dashboard:interview-start", body),
  answerInterview: (id, answer) => ipcRenderer.invoke("dashboard:interview-answer", { id, answer }),
  readSettings: () => ipcRenderer.invoke("dashboard:settings"),
  writeSettings: event => ipcRenderer.invoke("dashboard:settings-write", event),
  readSetup: () => ipcRenderer.invoke("dashboard:setup"),
  writeSetup: record => ipcRenderer.invoke("dashboard:setup-write", record),
  writeSetupKey: body => ipcRenderer.invoke("dashboard:setup-key", body),
  probeCli: provider => ipcRenderer.invoke("dashboard:setup-cli", provider),
  probeOllama: () => ipcRenderer.invoke("dashboard:setup-ollama"),
  installHooks: () => ipcRenderer.invoke("dashboard:setup-hooks"),
  openCliLogin: provider => ipcRenderer.invoke("dashboard:setup-cli-login", provider),
  readLicense: () => ipcRenderer.invoke("dashboard:license"),
  refreshLicense: () => ipcRenderer.invoke("dashboard:license-refresh"),
  licenseSignIn: email => ipcRenderer.invoke("dashboard:license-signin", email),
  licenseActivate: body => ipcRenderer.invoke("dashboard:license-activate", body),
  licenseCheckout: email => ipcRenderer.invoke("dashboard:license-checkout", email),
  licensePortal: email => ipcRenderer.invoke("dashboard:license-portal", email),
  openExternal: url => ipcRenderer.invoke("app:open-external", url),
  ...(demoScenarios ? {
    loadScenario: (name: string) => ipcRenderer.invoke("dashboard:demo-scenario", name),
    readScenario: () => ipcRenderer.invoke("dashboard:demo-scenario-read"),
  } : {}),
  openRecall: review => ipcRenderer.invoke("app:open-recall", review.cardId, review.editor),
  readUpdateStatus: () => ipcRenderer.invoke("app:update-status"),
  onUpdateStatus: listener => {
    const wrapped = (_event: IpcRendererEvent, status: UpdateStatus) => listener(status);
    ipcRenderer.on("app:update-status", wrapped);
    return () => { ipcRenderer.removeListener("app:update-status", wrapped); };
  },
  installUpdate: () => ipcRenderer.invoke("app:install-update"),
};
contextBridge.exposeInMainWorld("drawbridge", bridge);
