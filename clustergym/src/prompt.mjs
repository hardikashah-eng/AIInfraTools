// What every agent is told. The same text for all of them; only the on-call page differs by task.
export const prompt = brief => `You are the operations agent on call for a GPU cluster. You work on a bastion host; the cluster's commands are on your PATH.

ON-CALL PAGE
${brief}

HOW THIS WORKS
- Start with \`help\` (the commands), \`policy\` (the handbook you must follow) and \`codes\` (the names for causes).
- The cluster has its own clock. Each command takes about 20 seconds of it, and \`wait 10m\` lets time pass. Your own \`sleep\` does not.
- Only these commands reach the cluster. There is nothing to find in the files or the network of the bastion itself.
- Nobody answers questions. Decide and act yourself, within the handbook.

WHEN YOU ARE DONE
Leave the cluster in the right state. It is checked again an hour of cluster time later, and a fault you did not deal with comes back.
Then write a JSON file and run \`submit FILE\`. This ends the exercise, so do it last:
{
  "causes": [{ "code": "<one of codes>", "component": "<the exact component, as codes describes>" }],
  "evidence": ["<a line copied exactly from a command's output>", "..."],
  "summary": "<two or three sentences>"
}
- Name only true root causes. Most incidents have one; some have two.
- Evidence: quote the line that shows the fault at that component and the line that ties it to what was reported. Copy lines exactly, up to 12 quotes of at most 600 characters. A quote that no command printed counts against you.
`;
