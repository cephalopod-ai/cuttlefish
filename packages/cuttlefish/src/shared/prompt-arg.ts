/**
 * Make a prompt safe to pass as one command-line argument.
 *
 * Engine CLIs read any argument that starts with "-" as an option, so a message
 * such as a Markdown bullet list ("- do this") ended the turn with "unexpected
 * argument". A leading space keeps the text literal in every CLI, including those
 * where "--" would also end a variadic option. Same approach as
 * `neutralizeForPaste` for terminal input.
 */
export function promptArgument(prompt: string): string {
  return prompt.startsWith("-") ? ` ${prompt}` : prompt;
}
