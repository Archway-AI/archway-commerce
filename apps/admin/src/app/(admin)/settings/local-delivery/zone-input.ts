/** Keep each line as a separate postcode in the single-line zone field. */
export function pastedPostcodes(text: string) {
  return text.replace(/[\r\n]+/g, ", ");
}
