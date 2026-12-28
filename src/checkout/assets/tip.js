const tipForm = document.getElementById("tip-form");
if (tipForm) {
  const url = new URL(location.href);
  if (url.pathname.endsWith("/tip")) {
    url.pathname = url.pathname.slice(0, -4);
    history.replaceState(null, "", url);
  }
  const token = url.pathname.split("/").pop();
  tipForm.action = `/checkouts/cn/${token}/tip${url.search}`;
  const amount = tipForm.elements.namedItem("amount");
  const error = document.getElementById("tip-error");
  const validate = (invalid) => document.getElementById("checkout-form").dispatchEvent(new CustomEvent("tipvalidation", { detail: invalid }));
  amount?.addEventListener("invalid", () => validate(true));
  amount?.addEventListener("input", () => {
    validate(false);
    error.textContent = "";
    amount.removeAttribute("aria-invalid");
  });
  tipForm.addEventListener("submit", (event) => {
    const form = document.getElementById("checkout-form");
    if (form.inert || form.getAttribute("aria-busy") === "true") return event.preventDefault();
    if (event.submitter?.value === "custom") {
      const input = tipForm.elements.namedItem("amount");
      const [whole, fraction = ""] = input.value.split(/[.,]/);
      const minor = whole + fraction.padEnd(Number(input.dataset.digits), "0");
      if (!/^\d{1,18}$/.test(minor) || BigInt(minor) > BigInt(input.dataset.limit)) {
        event.preventDefault();
        input.setAttribute("aria-invalid", "true");
        error.textContent = input.dataset.maximum ? `Enter a tip of ${input.dataset.maximum} or less.` : "Enter a tip within the limit shown or choose No tip.";
        validate(true);
        input.focus();
        return;
      }
      tipForm.elements.namedItem("minor").value = minor;
    }
    form.dispatchEvent(new Event("input"));
    form.inert = true;
    // Payment and discounts have separate form owners but share the same checkout.
    form.closest("main").inert = true;
  });
}
