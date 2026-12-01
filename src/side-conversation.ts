// OMP side requests (/btw and the like) carry the whole main conversation followed by
// their own exchange. Most are one-shot, but a side request with a conversation key
// (/btw follow-ups) is continued: OMP sends the next question under the same session
// id and keeps provider state for it. Its mirror is kept between those turns so Claude
// Code resumes it and reads the cached conversation instead of writing it all again.
/** OMP's session id for a continued side conversation: `<session>:side:conversation:<key>`. */
export function isSideConversation(sessionKey: string): boolean {
	return sessionKey.includes(":side:conversation:");
}
