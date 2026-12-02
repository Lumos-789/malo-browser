export type BrowserToolbarState = {
  url: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
};

/** 人对 agent 发的信号在面板上的样子：做完了 / 暂停中 / 已停止。 */
export type HumanPanelState = {
  done: boolean;
  paused: boolean;
  stopped: boolean;
};
