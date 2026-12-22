import { createContext, useContext } from 'react';
import type { DeckView } from '../../shared/contract';
import type { NewTask } from '../../shared/domain';

export type Draft = Partial<Pick<NewTask, 'target' | 'mode' | 'content' | 'attachDiff' | 'workspaceId'>>;

export interface Place {
  view: DeckView;
  threadId: string | null;
  /** Prefills the composer. A new object means "open it now". */
  draft: Draft | null;
}

export interface Nav {
  place: Place;
  go(view: DeckView): void;
  openThread(id: string): void;
  compose(draft?: Draft): void;
}

export const NavContext = createContext<Nav>(null!);
export const useNav = (): Nav => useContext(NavContext);
