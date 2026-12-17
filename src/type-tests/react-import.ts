import {
  type MaypopKvValue,
  MaypopProvider,
  type MaypopProviderProps,
  type MaypopSession,
  useMaypop,
  useMaypopApp,
  useMaypopKV,
  useMaypopMode,
  useMaypopSession,
  useMaypopTheme,
  useMaypopViewer,
} from "../react.js";

function useTypedHooks(): [MaypopSession, MaypopKvValue<number>] {
  return [useMaypopSession(), useMaypopKV("count", 0)];
}
const provider: (props: MaypopProviderProps) => React.ReactElement =
  MaypopProvider;

void [
  useTypedHooks,
  provider,
  useMaypop,
  useMaypopApp,
  useMaypopMode,
  useMaypopTheme,
  useMaypopViewer,
];
