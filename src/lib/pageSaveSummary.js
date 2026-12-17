/**
 * The summary a page content save (saveNode) commits with. A save carries
 * the page body and the page-break's details together, so the summary says
 * which of them changed: "Page content updated", "Page details updated" or
 * "Page content and details updated", followed by ": <title> (<id>)" (the
 * id stays: the hax CLI reads it). A save that changes neither reads as a
 * content save. The commit's op code is not affected. Same rule as
 * PageSaveSummary in haxcms-php.
 */

// the page details a content save can set from its page-break, as the
// page stores them
const DETAIL_FIELDS = [
  (p) => p.title,
  (p) => p.slug,
  // published unless it says otherwise
  (p) => p.metadata.published !== false,
  (p) => p.metadata.hideInMenu,
  (p) => p.metadata.locked,
  (p) => p.metadata.hideTitle,
  (p) => p.metadata.overridePathauto,
  (p) => p.metadata.pageType,
  (p) => p.metadata.tags,
  (p) => p.metadata.icon,
  (p) => p.metadata.image,
  (p) => p.metadata.accentColor,
  (p) => p.metadata.relatedItems,
  (p) => p.metadata.linkUrl,
  (p) => p.metadata.linkTarget,
  (p) => (p.metadata.theme ? p.metadata.theme.key || "" : ""),
];

/**
 * A comparable snapshot of a page's details. The description counts only
 * when the save sends one: otherwise it is made from the body, so it follows
 * the content and is not a details change.
 */
function pageDetailsSnapshot(page, withDescription) {
  const p = {
    ...(page || {}),
    metadata: (page && page.metadata) || {},
  };
  // false, missing and empty all mean "not set"
  const values = DETAIL_FIELDS.map((read) => {
    const value = read(p);
    return value === undefined ||
      value === null ||
      value === false ||
      (Array.isArray(value) && value.length === 0)
      ? ""
      : value;
  });
  if (withDescription) {
    values.push(p.description || "");
  }
  return JSON.stringify(values);
}

function pageSaveSummary(page, detailsBefore, detailsAfter, contentChanged) {
  const detailsChanged = detailsBefore !== detailsAfter;
  let what = "Page content updated";
  if (detailsChanged && contentChanged) {
    what = "Page content and details updated";
  } else if (detailsChanged) {
    what = "Page details updated";
  }
  return what + ": " + page.title + " (" + page.id + ")";
}

module.exports = { pageDetailsSnapshot, pageSaveSummary };
