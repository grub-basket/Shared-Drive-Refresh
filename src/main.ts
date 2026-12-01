import { Notice, Plugin, setIcon, setTooltip } from "obsidian";
import { describeCheck, timeOf } from "./format";
import { CheckSummary, Refresher } from "./refresher";
import { DEFAULT_SETTINGS, Settings, cleanSettings } from "./settings";
import { SharedDriveRefreshSettingTab } from "./settings-tab";

/** Wait this long after Obsidian has opened before the first check. */
const START_DELAY_MS = 3000;
/** Coming back to Obsidian or opening notes checks at most this often. */
const QUICK_CHECK_GAP_MS = 3000;

export default class SharedDriveRefreshPlugin extends Plugin {
  settings: Settings = { ...DEFAULT_SETTINGS };
  refresher!: Refresher;
  private timer: number | null = null;
  private startDelay: number | null = null;
  /** The first check has been scheduled; settings changes before that don't start the timer early. */
  private started = false;
  private unloaded = false;
  private statusEl: HTMLElement | null = null;
  private lastQuick = 0;
  private settingTab!: SharedDriveRefreshSettingTab;

  onload(): void {
    // Registered first and synchronously, so the Options button shows right
    // after the plugin is turned on.
    this.settingTab = new SharedDriveRefreshSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    this.refresher = new Refresher(
      this.app,
      () => this.settings,
      (summary) => this.afterCheck(summary)
    );
    this.register(() => this.refresher.stop());

    this.addCommand({
      id: "check-now",
      name: "Check for changes now",
      callback: () => void this.checkNow(),
    });
    this.addCommand({
      id: "toggle-checking",
      name: "Turn checking on or off",
      callback: async () => {
        this.settings.enabled = !this.settings.enabled;
        await this.saveSettings();
        new Notice(this.settings.enabled ? "Checking for changes on disk is on." : "Checking for changes on disk is off.");
      },
    });

    this.registerDomEvent(window, "focus", () => this.quickCheck());
    this.registerEvent(this.app.workspace.on("file-open", () => this.quickCheck()));

    void this.loadSettings().then(() => {
      if (this.unloaded) return;
      this.app.workspace.onLayoutReady(() => {
        if (this.unloaded) return;
        this.startDelay = window.setTimeout(() => {
          this.startDelay = null;
          this.started = true;
          this.restartTimer();
          this.updateStatusBar();
          if (this.settings.enabled) void this.refresher.check("tick");
        }, START_DELAY_MS);
      });
    });
  }

  onunload(): void {
    this.unloaded = true;
    if (this.startDelay !== null) window.clearTimeout(this.startDelay);
    this.startDelay = null;
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
  }

  async loadSettings(): Promise<void> {
    this.settings = cleanSettings(await this.loadData());
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.restartTimer();
    this.updateStatusBar();
  }

  /** (Re)starts the timer from the current settings. */
  restartTimer(): void {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
    if (!this.settings.enabled || this.unloaded || !this.started) return;
    this.timer = window.setInterval(() => void this.refresher.check("tick"), this.settings.intervalSeconds * 1000);
  }

  private quickCheck(): void {
    if (!this.started || !this.settings.enabled || !this.settings.checkOnFocus) return;
    const now = Date.now();
    if (now - this.lastQuick < QUICK_CHECK_GAP_MS) return;
    this.lastQuick = now;
    void this.refresher.check("quick");
  }

  /** The command and the status bar: check now and say what happened. */
  async checkNow(): Promise<void> {
    const r = await this.refresher.check("manual");
    if (!r || !r.ran) {
      new Notice("Checking for changes works only in the desktop app, in a vault stored in a folder.");
      return;
    }
    new Notice(describeCheck(r, true));
  }

  private afterCheck(summary: CheckSummary): void {
    this.updateStatusBar();
    this.settingTab.refreshStatus();
    const picked = summary.added + summary.changed + summary.removed;
    if (picked && this.settings.noticeOnChanges) new Notice(describeCheck(summary, false));
  }

  updateStatusBar(): void {
    if (!this.settings.statusBar) {
      this.statusEl?.remove();
      this.statusEl = null;
      return;
    }
    if (!this.statusEl) {
      this.statusEl = this.addStatusBarItem();
      this.statusEl.addClass("shared-drive-refresh-status", "mod-clickable");
      this.statusEl.addEventListener("click", () => void this.checkNow());
    }
    const el = this.statusEl;
    el.empty();
    const icon = el.createSpan({ cls: "shared-drive-refresh-icon" });
    const last = this.refresher.last;
    let text: string;
    let tip: string;
    if (!this.settings.enabled) {
      setIcon(icon, "pause-circle");
      text = "Drive checks off";
      tip = "Shared Drive Refresh is off. Turn it on in its settings, or click to check once.";
    } else if (!last) {
      setIcon(icon, "refresh-cw");
      text = "Drive";
      tip = "Shared Drive Refresh: waiting for the first check. Click to check now.";
    } else if (last.unreachable || last.aborted) {
      setIcon(icon, "wifi-off");
      text = "Drive unreachable";
      tip = `Couldn't read the vault folder at ${timeOf(last.at)}. Nothing was changed; checks carry on. Click to try now.`;
    } else {
      setIcon(icon, "refresh-cw");
      text = timeOf(last.at);
      tip = `Shared Drive Refresh: ${describeCheck(last, false)} Click to check now.`;
    }
    el.createSpan({ text });
    setTooltip(el, tip, { placement: "top" });
  }
}

