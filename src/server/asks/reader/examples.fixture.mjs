// The three invented examples of prompt.md as answers, with what each must do to the list.
export const part = (sentences, kind, wants, { owed = true, line = null, fit = "none", words = "", title = null } = {}) => ({ sentences, kind, wants, owed, line, words, fit, title });

export const EXAMPLES = [
  {
    name: "a change, a go-ahead for a job of its own, and a fault on another line",
    lines: [{ id: "a1", title: "Order form for the bakery", opening: "make an order form for the bakery site" }, { id: "a2", title: "Newsletter for the Lyon shop", opening: "set up the Lyon newsletter" }],
    said: "The order form is ready. I can add gift cards or a loyalty stamp page.",
    message: "Lovely, but make the button green. And yes to the stamp page. Why does nobody in Lyon receive anything since Monday?",
    parts: [
      part([1], "change", "Green button on the order form", { line: "a1", fit: "shown", words: "order form" }),
      part([2], "go-ahead", "Add a loyalty stamp page", { line: "a1", fit: "plausible", title: "Loyalty stamp page" }),
      part([3], "request", "Find out why the Lyon newsletter stopped arriving", { line: "a2", fit: "shown", words: "Newsletter for the Lyon shop" }),
    ],
    opens: [["Loyalty stamp page", [2]]],
    joins: [["ask_a1", [1]], ["ask_a2", [3]]],
  },
  {
    name: "an answer, and a new wish in passing",
    lines: [{ id: "a4", title: "Choose a flour supplier", opening: "help me choose a flour supplier" }],
    message: "ok go with the second one\nalso the till prints each receipt twice",
    parts: [
      part([1], "answer", "Take the second flour supplier", { owed: false, line: "a4", fit: "shown", words: "flour supplier" }),
      part([2], "request", "Stop the till printing receipts twice", { title: "Till prints receipts twice" }),
    ],
    opens: [["Till prints receipts twice", [2]]],
    joins: [["ask_a4", [1]]],
  },
  {
    name: "separate faults under a wide line",
    lines: [{ id: "a6", title: "Redesign the garden shop", opening: "the garden shop looks old, redesign it" }],
    message: "Nicer, I'd go warmer overall. The basket forgets what I put in it. And the search box is hidden on phones",
    parts: [
      part([1], "change", "Warmer look for the redesign", { line: "a6", fit: "shown", words: "garden shop" }),
      part([2], "request", "Repair the basket losing its contents", { line: "a6", fit: "plausible", title: "Basket forgets its contents" }),
      part([3], "request", "Make the search box visible on phones", { line: "a6", fit: "plausible", title: "Search box hidden on phones" }),
    ],
    opens: [["Basket forgets its contents", [2]], ["Search box hidden on phones", [3]]],
    joins: [["ask_a6", [1]]],
  },
];
