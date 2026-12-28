/** Search and validation may reveal a group. Only the person using it should close it. */
export function expandDetails(reveal: boolean) {
  return (group: Pick<HTMLDetailsElement, "open"> | null) => {
    if (group && reveal) group.open = true;
  };
}
