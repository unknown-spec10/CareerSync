/**
 * Moves keyboard focus to the first form control that has a validation error.
 * Iterates in `fieldRefs` key order so focus lands on the earliest invalid
 * control in visual form order.
 */
export function focusFirstInvalidField(fieldRefs, errors) {
  if (!fieldRefs || !errors) return null

  const keys = Object.keys(fieldRefs)
  for (const key of keys) {
    if (errors[key]) {
      const node = fieldRefs[key]?.current
      if (node && typeof node.focus === 'function') {
        node.focus()
        return node
      }
    }
  }

  for (const key of Object.keys(errors)) {
    if (errors[key]) {
      const node = fieldRefs[key]?.current
      if (node && typeof node.focus === 'function') {
        node.focus()
        return node
      }
    }
  }

  return null
}
