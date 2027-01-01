// Shared shapes. Every src/*.ts file is a classic script, so all declarations here and there are global.
// Units: ms is integer epoch (or contract-offset) milliseconds, price is in chart units (ticks for CME,
// whole USDT for Binance), exact is the untouched exchange price and qty stays in feed units.

declare const module:{exports:unknown}|undefined;
declare function require(id:'./flow.js'):{Flow:typeof Flow;clusters:typeof clusters;profile:typeof profile};
declare function require(id:'./analytics.js'):{rangeProfile:typeof rangeProfile};
// Filled in by build.py inside view.html.
declare const events:MboEvent[];
declare const midnightSample:[ms:number,id:number,price:string,size:string,maker:boolean][];

type Side='B'|'A';
type TradeSide=Side|'N';
type Direction=1|-1;
type Timer=ReturnType<typeof setTimeout>;
type Signal=AbortSignal;
type Nullable<T>=T|null|undefined;
type StatusColor='green'|'red';
type Ctx=CanvasRenderingContext2D;
/** Ids of controls with a value, for the settings that are saved and restored by name. */
type ControlId={[K in keyof DeskElements]:DeskElements[K] extends HTMLInputElement|HTMLSelectElement?K:never}[keyof DeskElements];
type InputId={[K in keyof DeskElements]:DeskElements[K] extends HTMLInputElement?K:never}[keyof DeskElements];
type SelectId={[K in keyof DeskElements]:DeskElements[K] extends HTMLSelectElement?K:never}[keyof DeskElements];

// ---- Feed records ----
type MboAction='R'|'A'|'M'|'C'|'F'|'T'|'N';
/** Ordered adapter tuple. Flag 128 ends an exchange event, 32 marks a snapshot row. */
type MboEvent=[ms:number,action:MboAction,side:TradeSide,price:number,qty:number,id:string,flags:number];
interface Trade {ms:number;price:number;qty:number;side:TradeSide;exact?:number;id?:number;seq?:number;n?:number}
/** A Binance print. price is the whole-USDT bucket of exact. */
interface Tick {ms:number;price:number;exact:number;qty:number;side:Side;id:number;n?:number}
/** Persisted form of a raw futures trade, without the derived price bucket. */
interface StoredTrade {ms:number;id:number;exact:number;qty:number;side:Side}
/** What the behaviour detectors read. */
interface Print {ms:number;exact:number;qty:number;side:TradeSide;price?:number}
interface AggTrade {a:number;p:string;q:string;f:number;l:number;T:number;m:boolean;e?:string;s?:string;st?:number;nq?:string;E?:number}
type QuoteRow=[price:string,qty:string];
interface DepthSnapshot {lastUpdateId:number;bids:QuoteRow[];asks:QuoteRow[]}
interface DepthUpdate {U:number;u:number;pu:number;b:QuoteRow[];a:QuoteRow[];T:number;E:number;e?:string;s?:string;st?:number}
/** Binance kline row: open time, OHLC and volume as text, close time, quote volume, trades, taker buys. */
type Kline=[open:number,o:string,h:string,l:string,c:string,volume:string,close:number,quote:string,trades:number,buy:string,buyQuote:string,unused:string];

// ---- Order flow ----
interface DepthPoint {ms:number;b:number;a:number}
interface FlowMove {ms:number;p:number;s:Side;d:number;matched:number}
interface FlowChange {add:number;drop:number;fill:number}
interface OrderLog {ms:number;p:number;s:Side;before:number;after:number;matched:number;reason:string;seq:number}
interface Quote {B?:number|null;A?:number|null}
interface BookLevel {size:number;ids?:Map<string,number>}
interface MboLevel {size:number;ids:Map<string,number>}
interface RestingOrder {side:Side;price:number;qty:number;since:number;snapshot:boolean}

// ---- Bars and profiles ----
interface LevelVolume {buy:number;sell:number;unknown:number}
interface PriceBar {open:number;high:number;low:number;close:number}
interface FootprintBar extends PriceBar {
  m:number;volume:number;delta:number;rows:Map<number,LevelVolume>;
  /** Unrounded prices, when rows are grouped. */
  raw?:PriceBar;grid?:number;count?:number;
  /** Totals are official but the price ladder is not loaded yet. */
  pending?:boolean;
}
interface CvdBar extends PriceBar {m:number;pending?:boolean;priorVolume?:number;endVolume?:number}
interface BarClusters {buy:Set<number>;sell:Set<number>;bidRun:Set<number>;askRun:Set<number>;poc:number|null}
interface ProfileLevel extends LevelVolume {volume:number;delta:number;periods:Set<number>}
interface VolumeProfile {
  levels:Map<number,ProfileLevel>;total:number;delta:number;vwap:number|null;poc:number|null;
  max:number;val:number;vah:number;inArea:number;
}
interface AnchoredPoint {m:number;mean:number;volume:number;sigma:number}
interface SessionProfile {t1:number;t2:number;dist:VolumeProfile}

// ---- Depth snapshots ----
interface BookFrame {
  ms:number;levels:[key:string,size:number][];bid:number;ask:number;low:number;high:number;
  /** Ask, ask size, bid, bid size, best first. */
  raw?:Float64Array;reset?:boolean;invalid?:false;
}
/** A crossed or empty book. It ends the previous frame without replacing it. */
interface BrokenFrame {ms:number;levels:[];reset:true;invalid:true;bid?:undefined;ask?:undefined;low?:undefined;high?:undefined;raw?:undefined}
type DepthFrame=BookFrame|BrokenFrame;
interface HistoryChunk {start:number;end:number;trades?:(Trade|Tick)[];frames?:DepthFrame[]}
interface BookChange {p:number;row:DepthPoint;replaced:DepthPoint|null|undefined}
interface JournalEvent {ms:number;ops:BookChange[];moves:number;changes:number}

// ---- Tapes ----
/** A tape row. Whole-day tapes leave out the id. */
type TapePrint=Omit<Tick,'id'>&{id?:number};
interface TickTape {
  readonly count:number;
  msAt(i:number):number;
  rows(until:number,from?:number,to?:number):Generator<TapePrint,void,unknown>;
}
interface QuarterTape extends TickTape {ticks:Tick[]}
/** A tape that also answers price lookups, as event studies need. */
interface PriceSeries {
  readonly count:number;
  msAt(i:number):number;priceAt(i:number):number;
  rows(until:number,from?:number,to?:number):Generator<Print,void,unknown>;
}
interface DaySeries extends TickTape {priceAt(i:number):number}
interface DayPage {
  from:number;start:number;end:number;count:number;previousVolume:number;previousCvd:number;trades():Tick[];
}
interface DayTape {
  symbol:string;dayMs:number;count:number;volume:number;cvd:number;series:DaySeries;
  firstId:number;lastId:number;pages:DayPage[];l2Pages():DayPage[];
}
interface SampledDepth {incremental?:undefined;rows:number;kept:number;frames(from:number,to:number):DepthFrame[]}
interface IncrementalDepth {
  incremental:true;rows:number;updates:number;resets:number;skipped:number;
  segment(from:number,to:number):L2Segment;
  batches(until:number):Generator<DepthBatch,void,unknown>;
}
/** The loaded day: its tape, plus depth once the user adds a file. */
interface DaySession extends DayTape {
  verified?:boolean;basePages?:DayPage[];depth?:SampledDepth|IncrementalDepth;chart?:DayChart;
}

// ---- L2 ----
type L2Change=[side:Side,price:number,qty:number,since?:number];
interface L2Event {ms:number;changes:L2Change[];reset?:boolean;seed?:boolean}
interface L2Segment {events:L2Event[];frames:DepthFrame[]}
/** pairs alternates signed cents (positive bids) and absolute size. It is reused between yields. */
interface DepthBatch {ms:number;reset:boolean;pairs:number[]}
interface L2Options {wallQty:number;bigQty:number;holdMs:number;windowMs:number;reactionMs:number;near:number;limit:number}
type ApproachOutcome='unobserved'|'gone'|'weakened'|'refilled'|'strengthened'|'unchanged';
interface WallApproach {
  firstMs:number;lastMs:number;qtyBefore:number;qty:number;traded:number;added:number;removed:number;
  refill:number;outcome:ApproachOutcome;pending:boolean;
}
interface L2Wall {
  side:Side;price:number;start:number;end:number|null;active:boolean;endReason:string|null;
  duration:number;qty:number;peak:number;lastApproach:WallApproach|null;
}
interface L2Absorption {side:Side;price:number;start:number;end:number;traded:number;refill:number;qtyStart:number;qty:number;status:'interrupted'|'pending'|'held'}
interface L2Reaction {
  ms:number;id?:number;side:TradeSide;price:number;qty:number;due:number;status:'interrupted'|'pending'|'done';
  endPrice:number|null;change:number|null;follow:number|null;
}
interface L2Level {side:Side;price:number;since:number;qty:number;added:number;removed:number}
interface L2Result {
  walls:L2Wall[];absorptions:L2Absorption[];reactions:L2Reaction[];levels:Map<string,L2Level>;
  changes:(L2Level&{last:number})[];
}
type L2Tab='walls'|'changes'|'absorptions'|'reactions';

// ---- Recent 30 days ----
/** One official 15m bar. Ladder and tape are present once its trades have been checked against it. */
interface Quarter extends PriceBar {
  ms:number;volume:number;delta:number;count:number;priorCvd:number;priorVolume:number;priorCount:number;
  rows?:Map<number,LevelVolume>;tape?:QuarterTape;min?:number;max?:number;firstId?:number;lastId?:number;
  provisional?:boolean;domVerified?:boolean;reactions?:Partial<Record<Direction,LevelReaction>>;sequences?:Sequence[];
}
/** The played part of a quarter, aggregated from its prints. */
interface QuarterPart extends PriceBar {
  ms:number;volume:number;delta:number;count:number;priorCvd:number;rows?:Map<number,LevelVolume>;
  min?:number;max?:number;priorVolume?:number;
}

// ---- The book behind the chart ----
interface BookBase {
  trades:(Trade|Tick)[];time:number;bbo:Quote;volume:number;cvd:number;
  live?:boolean;start?:number;end?:number;pos?:number;age?:number;seq?:number|null;frames?:number;
  revision?:number;previousCvd?:number;previousVolume?:number;tradeCount?:number;
  low?:number|null;high?:number|null;flow?:Flow;levels?:Map<string,BookLevel>;
  orders?:Map<string,RestingOrder>;events?:MboEvent[];
  frameTime?:number|null;hasDepth?:boolean;l2?:L2Segment|null;reactionTrades?:(Trade|Tick)[];
  _frames?:DepthFrame[];_frameMs?:Float64Array;_trades?:(Trade|Tick)[];
  fullDay?:boolean;interval?:OnlineInterval;
  seek?(ms:number):unknown;
}
interface OnlineInterval {symbol:string;from:number;to:number;step:number}
/** Replay, live Binance book, archive page or dxFeed tape. */
interface SessionBook extends BookBase {
  month?:undefined;continuous?:undefined;rit?:undefined;ritHeat?:undefined;ritMarks?:undefined;dxSymbol?:string;dxTick?:number;
}
/** Local Rithmic desk. It has prints and quotes, but no replayable book. */
interface RithmicBook extends BookBase {
  month?:undefined;continuous?:undefined;rit:true;dxSymbol:string;dxTick:number;revision:number;start:number;
  ritHeat(c:Ctx,g:PlotView):void;
  evicted?:[day:number,buy:number,sell:number];
  dayBase?:{day:number;priorVolume:number;priorCvd:number};
  retainedCvd?:number;retainedVolume?:number;
  /** ATAS X only. */
  ritMarks?(c:Ctx,g:PlotView):void;quarters?:Map<number,{priorVolume:number;priorCvd:number}>;drawKey?:string;
}
interface MonthState {
  month:true;continuous:boolean;follow:boolean;archiveStop:number;quarters:Map<number,Quarter>;
  tapes:Map<number,TickTape>;complete:Set<number>;revision:number;tradeCount:number;
  seek(ms:number):MonthBook;
}
/** The last 30 completed days, optionally continued by the live trade stream. */
interface MonthBook extends BookBase,MonthState {
  rit?:undefined;ritHeat?:undefined;ritMarks?:undefined;dxSymbol?:undefined;dxTick?:undefined;
  start:number;end:number;pos:number;revision:number;tradeCount:number;seek(ms:number):MonthBook;
  partial?:QuarterPart|null;lastPrice?:number;waiting?:boolean;chart?:MonthChart|null;keep:Set<number>;missing:number[];
  viewKey?:string;bulk?:boolean;paused?:boolean;failure?:string;timer?:Timer|null;controller?:AbortController|null;
  loadingDay?:number;lastTrim?:number;trimSpan?:number;
  lastId?:number;tradeEpoch?:number;connected?:boolean;stopped?:boolean;
}
type DeskBook=SessionBook|RithmicBook|MonthBook;

// ---- Chart ----
interface Point {x:number;y:number}
interface Cell {m:number;p:number}
interface Hover {m?:number;p?:number;x?:number;peerMs?:number}
interface PlotView {
  labelBoxes?:{x:number;y:number;w:number;h:number}[];
  compact:boolean;collapsed:boolean;footer:number;timeStride:number;grid:number;span:number;first:number;now:number;
  edge:number;bottom:number;width:number;left:number;right:number;x(m:number):number;y(p:number):number;
  from:number;to:number;bounds:[start:number,end:number];visible:FootprintBar[];step:number;centre:number;
  at(pt:Point):Cell;
}
interface PriceRange {centre:number;step:number}
interface PlotDrag extends Point {
  id:number;g:PlotView;signal?:FlowCandidate;scenario?:string;target:ScanHit|null|undefined|false;lastX:number;lastAt:number;kind:'price'|'time'|'pan';moved:boolean;
  vertical?:boolean;speed?:number;
}
interface PickState {picked:number|null;pinned:number|null;focused:string|null}
interface ChartHistory {start:number;span:number;grid:number;bars:Map<number,FootprintBar>;series:Map<number,CvdBar>;count?:number;ensure?(from:number,to:number):void}
interface DayChart extends ChartHistory {count:number;cvd:number}
interface MonthChart extends ChartHistory {time:number;ensure(from:number,to:number):void}
interface FootprintState {
  bars:Map<number,FootprintBar>;g:PlotView|null;mouse:Point|null;drag:PlotDrag|null;
  beforeClick:PickState|null;pendingClick:PickState|null;
  right:number|null;width:number|null;centre:number|null;step:number|null;tail?:number|null;
  history?:ChartHistory|null;lastReadout?:string;
}
type ChartMode='footprint'|'heat'|'candle'|'profile'|'bubble';
type TextPainter=(t:string,x:number,y:number,color?:string,size?:number,bold?:boolean,limit?:number)=>void;
type LabelPainter=(t:string|number,x:number,y:number,color?:string,align?:CanvasTextAlign,size?:number,max?:number)=>void;
interface LayerSurface {c:Ctx;w:number;h:number;label:LabelPainter}

// ---- Annotations ----
type DirectedKind='segment'|'ray'|'infinite'|'ruler';
type DrawTool='pan'|'anchor'|'line'|'box'|'range'|DirectedKind;
interface PathMark {kind:DirectedKind;t1:number;t2:number;p1:number;p2:number}
interface BoxMark {kind:'box';t1:number;t2:number;p1:number;p2:number}
interface LineMark {kind:'line';p1:number}
interface RangeMark {kind:'range';t1:number;t2:number;p1?:number;p2?:number}
type Mark=PathMark|BoxMark|LineMark;
interface MarkSnapshot {items:Mark[];range:RangeMark|null;anchor:number|null}
interface DeskNotes extends MarkSnapshot {history:MarkSnapshot[]}
type BoxCorner=['t1'|'t2','p1'|'p2'];
type MarkCorner=1|2|BoxCorner;
interface MarkHit {i:number;corner?:MarkCorner|null}
interface MarkGesture {
  id:number;g:PlotView;start:Cell;original:Mark|null;corner:MarkCorner|null|undefined;kind:Mark['kind']|'range';preview?:Mark|RangeMark;
}
interface TimeDrag {x:number;g:PlotView;id:number}
interface FixedProfile {book:DeskBook;key:string;revision?:number;dist:VolumeProfile|null}
interface LayerState {
  book:DeskBook|null;tool:DrawTool;gesture:MarkGesture|null;hover:Hover|null;cvdDrag:TimeDrag|null;
  series:Map<number,CvdBar>;dist:VolumeProfile|null;fixed?:FixedProfile|null;seriesKey?:string|null;
  /** Set by bindLayers() before anything paints. */
  notes:DeskNotes;selected:number;lo?:number;hi?:number;grid?:number;area?:number;
}

// ---- Studies ----
interface StudyZone {m:number;lo:number;hi:number;side:Side;end:number|null}
interface StudyHit {m:number;p:number;volume:number;delta:number}
interface StudyResult {big:Trade[];hits:StudyHit[];zones:StudyZone[]}
interface FlowEvent {m:number;p:number;side:Side;ms:number}
interface DivergenceEvent extends FlowEvent {prevM:number;prevP:number;prevCvd:number;cvd:number}
interface AbsorptionEvent extends FlowEvent {qty:number;retreat:number}
interface BurstEvent extends FlowEvent {qty:number;count:number;firstMs:number;lo:number;hi:number}
interface IcebergEvent extends FlowEvent {qty:number;count:number;firstMs:number}
interface FlowEvents {divergence:DivergenceEvent[];absorption:AbsorptionEvent[];bursts:BurstEvent[];icebergs:IcebergEvent[]}

// ---- Trade behaviours ----
type BehaviorKind='sweep'|'ladder'|'exhaustion'|'trapped'|'spoof'|'zone';
type WallCaseKind='absorb'|'refill'|'pull';
interface Outcome {d:number;mfe:number;mae:number}
/** Fields added by scoreEvents() and annotateContext(). */
interface Scored {ms:number;side:Side;price:number;reference:number;outcomes:(Outcome|null)[];cvd60?:number|null;div?:Side|''}
interface BehaviorEvent extends Partial<Scored> {
  kind:BehaviorKind;ms:number;start:number;side:Side;price:number;low:number;high:number;qty:number;detail:string;until?:number;
}
interface WallCase extends Partial<Scored> {kind:WallCaseKind;ms:number;side:Side;price:number}
type ScoredBehavior=BehaviorEvent&Scored;
type ScoredCase=(BehaviorEvent|WallCase)&Scored;
type StudyDistribution={n:0;missing:number;pending:number}|{
  n:number;missing:number;pending:number;up:number;avg:number;p10:number;p50:number;p90:number;mfe:number;mae:number};

// ---- Recognition ----
interface ScanBar extends PriceBar {m:number;ms?:number;volume:number;delta:number;cvd:number}
interface ScanTurn {m:number;price:number;dir:Direction;known:number}
interface ScanSignal {m:number;name:string;dir:Direction;price:number;why:string}
interface DepthSample extends HeatSample {
  ms:number;mid:number;lo:number;levels:Float32Array;bid:Float64Array;ask:Float64Array;session:number;seq:number;
}
interface FlowEstimate {eat:number;pull:number;add:number;label:'疑撤'|'疑吃'|'混合'}
interface LiveWall {price:number;size:number;ms:number;start:number;dir:Direction;change5s?:number|null;flow?:FlowEstimate|null}
interface ScanLevel {id:string;name:string;p:number;why:string;ms?:number;dir?:Direction;at?:number}
interface ReactionRef {name?:string;price:number;at:number}
interface ScanEvent {
  m:number;name:string;dir:Direction;price:number;why:string;ms?:number;wall?:boolean;exit?:boolean;joint?:boolean;
  sequence?:SequenceStatus;reaction?:ReactionRef|null;
}
interface ScanHit {x:number;y:number;w:number;h:number;event?:ScanEvent;level?:ScanLevel;bandY?:number}
interface WallLabel {level:ScanLevel;y:number;cy:number;size:number;qty:string;change:number|null|undefined;cause:string}
interface WallLayout {taken:number[];labels:WallLabel[];width:number}

// ---- Fixed levels, sequences and joint signals ----
type MinuteBars=Map<number,Kline>;
type DepthSides=[bids:[price:number,qty:number][],asks:[price:number,qty:number][]];
interface ReferenceLevel {name:string;price:number;dir:Direction}
/** pass and reject are measured. away and missing say why nothing could be measured. */
interface LevelReaction extends Partial<ReferenceLevel> {
  status?:'away'|'missing'|'pass'|'reject';reason?:string;at?:number;returnBp?:number;
  n?:number;local?:number;pressure?:number;defense?:number;back?:boolean;absorption?:boolean;wall?:boolean;
}
type SequenceKind='absorption'|'breakout'|'false_break';
type SequenceStatus=SequenceKind|'unclear'|'missing';
interface Sequence {
  side:Direction;name:string;price:number;ms:number;typical:number;back:number;status:SequenceStatus;reason:string;
  touch?:number;at?:number;breach?:number;outside?:number;recovery?:number;retest?:number;failed?:boolean;hold?:number;
  confirm?:number;dir?:Direction|null;pressure?:number;local?:number;drain?:number;refill?:number;n?:number;matched?:number;
  first?:number;second?:number;stalled?:boolean;multiple?:number|null;
}
type DomShares=[add:number|null,pull:number|null,hold:number|null,take:number|null];
interface DomGrade {names:string[];pass:boolean}
interface JointSignal {
  seed:number;ms:number;dir:Direction;confirmed:boolean;level:boolean;names:string[];factors:string[];price:number;core:boolean;
}

// ---- Perpetual desk ----
interface Liquidation {ms:number;price:number;size:number;short:boolean;usd:number}
interface PerpetualDesk {
  book:MonthBook;wallFlow:WallFlow;oi:Map<number,number>;rates:{time:number;v:number}[];liq:Liquidation[];
  frames:DepthSample[];trades:Tick[];sum:number;seen:Set<string>;split:boolean;
  depth?:PerpetualBook|null;session?:number;latest?:number;listening?:boolean;since?:number;
  current?:{time:number;v:number};funding?:{v:number;time:number;next:number};
}
/** Prices that had no quote before this update, by side. */
interface FreshPrices {B:Set<number>;A:Set<number>;ms:number}
interface VisibleSide {seen:Map<number,{q:number;since:number}>}
type VisibleBook=Record<Side,VisibleSide>;

// ---- MBO lab ----
interface MboIceberg {
  pos:number;ms:number;key:string;type:'same'|'swap';id:string;side:Side;price:number;filled:number;shown:number;refills:number;hidden:number;
  before?:number;clip?:number;after?:number;
}
interface MboStop {
  pos:number;ms:number;side:Side;lo:number;hi:number;qty:number;levels:number;aggressors:number|null;ids:(string|null)[];
  executions?:[price:number,qty:number][];events?:number;start?:number;
}
interface MboSweep {
  pos:number;ms:number;side:Side;id:string|null;qty:number;paired:number;executions:[price:number,qty:number][];
  lo:number;hi:number;first:number;last:number;prices:Set<number>;passive:number;levels:number;
}
/** Any of the three, for the shared list. The kind next to it says which fields are present. */
type MboResult=Pick<MboIceberg,'pos'|'ms'|'side'>&{id?:string|null}&Partial<Omit<MboIceberg,'id'>>&
  Partial<Omit<MboStop,'side'>>&Partial<Omit<MboSweep,'side'|'id'>>;

// conditions.ts assigns these on window, only where there is a document.
declare var setupConditions:()=>void;
declare var renderConditions:(action?:''|'add'|'clear')=>void;
