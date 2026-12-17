import maypop, {
  getMaypop,
  type Maypop,
  maypop as namedMaypop,
} from "../index.js";

const defaultSdk: Maypop = maypop;
const namedSdk: Maypop = namedMaypop;
const deferredSdk: Maypop = getMaypop();

void [defaultSdk, namedSdk, deferredSdk];
