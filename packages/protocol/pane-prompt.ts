// The prompt card a pane's screen shows (GET /api/pane/prompt) and the answer to it.
import type { CommandOutcome } from "./slash-commands.ts";

/** GET /api/pane/prompt response; `suggestion` and `restored` are absent from older servers. */
export interface PanePromptResponse {
  /** the waiting TUI menu, or null when none is on screen */
  prompt: InteractivePrompt | null;
  /** the next prompt the agent suggests when no menu waits */
  suggestion?: string | null;
  /** the chat's last message, when the agent put it back as typed text in its input box */
  restored?: string | null;
  /** the pane's tracked command outcomes */
  outcomes?: CommandOutcome[];
}

/**
 * GET /api/pane/prompt: an agent's interactive TUI menu currently on the pane's screen
 * (Claude/omp/codex question, approval or plan prompts), parsed server-side from the
 * visible text. `id` names what the prompt says and which asking of it this is: an answer
 * names it, and one whose prompt changed between the read and the click is refused (409
 * prompt_changed) instead of misfired. The same question asked again has another id only where
 * the server saw the first asking end (a read without it, an answer through this route, the
 * agent back at work); a prompt answered outside the app and asked again unseen keeps its id.
 * The client tells one prompt from the next by the id alone.
 */
export interface InteractivePrompt {
  id: string;
  agent: string;
  kind: "question" | "approval" | "plan" | "menu";
  title: string;
  question: string;
  body: string | null;
  options: InteractivePromptOption[];
  multi_select: boolean;
  /** `markdown`: the question and the options' labels and descriptions are the agent's own Markdown
   * (omp's open ask call, once the screen's menu proves it is that call). Absent: plain text, as drawn */
  text_format?: "markdown";
  /** Native OpenCode question explicitly marked required: false; an empty answer skips it. */
  optional?: true;
  /** A multi-select whose typed answer goes with its checks in one answer (pi-ask's ask_user; OpenCode's native form says so by its agent). */
  checks_with_text?: true | undefined;
  /** Moving between steps saves the step's unsent edits on the server (pi-ask's ask_user): a step button never waits for them. */
  drafts_saved?: true;
  /** index of the "type your own answer" option, when the menu has one */
  custom_option_index: number | null;
  /** a question in Codex's queue while Codex keeps working: only the card answers it. Collapsed,
   * a message typed in the chat still goes to Codex; open in the terminal, the queue holds the
   * input, so the chat sends nothing until it is answered or closed */
  queued?: "collapsed" | "open";
  /** the questions of a form that asks several at once (omo), in order: which are answered and
   * which one the card asks now (none while the answers are reviewed). Absent for one question */
  steps?: InteractivePromptStep[] | undefined;
  /** the answers a review asks to submit (Claude, omp), each question with what was picked for it,
   * read whole where the terminal wrapped them. A question cut off above the pane's top is null */
  answers?: InteractivePromptAnswer[];
  /** whether the prompt can step back to a previous question in a multi-step form */
  can_step_back?: boolean | undefined;
  /** whether the prompt can go on to the next question without answering this one, as the agent's own
   * key does (omo's Tab, Codex's →, Hermes's Tab): answered with `step_next` */
  can_step_next?: boolean | undefined;
  /** previously selected option index for a single-select step, if any */
  default_option_index?: number | null | undefined;
  /** previously selected option indices for a multi-select step, if any */
  default_option_indices?: number[] | undefined;
  /** previously entered custom text for a step, if any */
  default_custom_text?: string | undefined;
  /** the last-resort card for a blocked pane no reader knows: answered with its own buttons only,
   * so a message typed in the chat still goes to the agent as typed */
  fallback?: true;
  /** Claude's plan file behind a plan card, whose whole text is then the body: opened in the file viewer */
  plan_file?: string;
  /**
   * Claude's own words drawn over its question on the pane's screen, paragraphs parted by a blank line;
   * lines the pane wrapped are joined back only between plain prose, every other break kept as drawn. Claude Code (2.1.311) writes them to its session file only
   * with the answer, so until then the card shows them, as read off the screen. Absent when the
   * screen shows no words of Claude's right over the question, or not where they start; not part
   * of the card's id.
   */
  screen_words?: string;
  /**
   * The preview Claude draws for the option under its cursor (AskUserQuestion's `preview`), read off
   * the screen as drawn: rows a long line wrapped into at the box's width stay apart, and a long
   * preview is cut to its first rows, `hidden_lines` more in the terminal. Claude draws only that
   * option's, so it follows the cursor; not part of the card's id. Absent without a preview box.
   */
  option_preview?: { option_index: number; text: string; hidden_lines?: number };
  /**
   * The card's own words, which the bridge wrote rather than read off the agent's screen (an Esc
   * offered as Close, a fallback card's title): for each such field above, its English as a key with
   * its values (packages/protocol/card-text.ts), so the client shows it in the user's language. A field not
   * named here is the agent's own text, shown as it is; an older bridge names none.
   */
  own_text?: {
    title?: CardText;
    question?: CardText;
    body?: CardText;
    /** by index into `options` */
    labels?: Record<number, CardText>;
    /** by index into `options` */
    descriptions?: Record<number, CardText>;
    /** by index into `steps` */
    steps?: Record<number, CardText>;
  } | undefined;
}

/** Card text the bridge wrote itself: an English key of the client's dictionaries, and the values of its `{placeholders}`, which may be card text too. */
export interface CardText {
  key: string;
  vars?: Record<string, string | number | CardText>;
}

export interface InteractivePromptStep {
  label: string;
  answered: boolean;
  current: boolean;
  /** The native widget can switch to this step without submitting an answer. */
  can_navigate?: boolean | undefined;
}

export interface InteractivePromptAnswer {
  question: string | null;
  answer: string | null;
  /** the note typed with the answer (omp) */
  note?: string;
}

export interface InteractivePromptOption {
  /** Release a blocking hook instead of selecting an answer (also on a multiple-choice card). */
  action?: "terminal";
  label: string;
  description: string | null;
  /** true when the agent explicitly marked this option as its recommended pick. */
  recommended?: true;
}

/** POST /api/pane/prompt/answer body. One answer or navigation action; native OpenCode multiselect may combine option_indices and custom_text. */
export interface PromptAnswer {
  pane_id: string;
  prompt_id: string;
  option_index?: number;
  option_indices?: number[];
  custom_text?: string;
  step_back?: boolean;
  /** to the next question, this one left unanswered (`can_step_next`) */
  step_next?: boolean;
  step_index?: number;
  /** Unsent edits for the current OpenCode step, saved only when navigating back. */
  draft?: { option_indices: number[]; custom_text: string };
}
