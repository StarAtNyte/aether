/** Editor-level services: the open project and leaving the editor cleanly. */
import { createContext, useContext } from 'react';

/** What the editor chrome needs from the route that hosts it. */
export interface EditorServices {
  projectId: string;
  /** Where {@link leave} leads, as a menu label ("Back to Rooms", "Back to projects"). */
  leaveLabel: string;
  /** Save, capture a thumbnail and go back: to the category of the template the project was made from, else to the projects home. */
  leave(): Promise<void>;
  /** Save, then open the "New project" dialog on the home page. */
  newProject(): Promise<void>;
  /** Duplicate the open project (after saving) and open the copy. */
  duplicate(): Promise<void>;
  /** Delete the open project (after the caller confirmed) and go back to the projects home; the home shows the Undo toast. */
  deleteProject(): Promise<void>;
}

/** Context (null outside an editor route, e.g. in unit tests). */
export const EditorContext = createContext<EditorServices | null>(null);

/** Editor services, or null when the editor runs without a project host. */
export function useEditor(): EditorServices | null {
  return useContext(EditorContext);
}
