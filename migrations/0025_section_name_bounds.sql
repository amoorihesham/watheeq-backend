-- Section names carry the contract's bounds in the database too (phase 8 review, T2 follow-up).
--
-- 0024 only required a trimmed, non-empty name. `SectionInput.name` is 1 to 100 characters and
-- holds no control character, no line or paragraph separator, and no bidirectional embedding,
-- override, or isolate mark; the application checks that at the HTTP edge, and these two checks are
-- the guard no writer can skip. The pattern is the contract's, as a Postgres regular expression
-- (U+200E and U+200F stay allowed, for Arabic text); `char_length` counts characters like the
-- schema's `maxLength`.
--
-- A note on 0024, which has run and is not edited: the comment there says the partial index
-- `section_members_one_manager_key` "also serves the lookup of a section's members". It does not,
-- since it holds managers only; `section_members_section_idx` is the index that serves member
-- lookups.
ALTER TABLE sections
  ADD CONSTRAINT sections_name_length CHECK (char_length(name) <= 100),
  ADD CONSTRAINT sections_name_no_control_characters
    CHECK (name !~ '[\u0000-\u001f\u007f-\u009f  ‪-‮⁦-⁩]');
