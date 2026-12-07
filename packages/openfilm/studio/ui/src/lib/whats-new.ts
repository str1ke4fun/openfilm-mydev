/**
 * What this release brings, said to the person after an update, in every language Studio speaks (a release without them
 * all does not compile), grouped as new, improved and fixed. Only this release's: the dialog tells what the version now
 * running brings, and the changelog on GitHub keeps every release's.
 *
 * Written when a release is made (the "Version packages" pull request), in place of the release before's: the
 * changesets say everything that changed, for the changelog; these say every change a person would notice, in their
 * words, one line each (at most 24). A version without them fails the tests (whats-new.test.ts), so that pull request
 * cannot be merged until they are written.
 *
 * After an update they appear once (Studio's prefs keep `seenVersion`). A new install shows none: there is nothing it
 * was updated from.
 */
import type { Language } from '@/i18n';

export type NoteKind = 'new' | 'improved' | 'fixed';
export interface ReleaseNote { kind: NoteKind; text: string }
export interface ReleaseNotes { version: string; date: string; notes: Record<Language, ReleaseNote[]> }

export const RELEASE: ReleaseNotes = {
  "version": "0.5.0-custom.1",
  "date": "2026-12-07",
  "notes": {
    "en": [
      {
        "kind": "new",
        "text": "Fit a look from a reference clip and apply it to your shots: the Color editor has a Looks tab with a live preview."
      },
      {
        "kind": "new",
        "text": "Each color zone in the Color editor is shown as an evidence card, with breakdown and apply tasks you can follow."
      },
      {
        "kind": "new",
        "text": "The first import, audio detach and export each open with a short risk list, shown once per computer."
      },
      {
        "kind": "new",
        "text": "Model cards say what each model can do, and one environment panel says whether this computer is ready."
      },
      {
        "kind": "new",
        "text": "Settings → Services: add your own media service and its models; they join the media pickers and the key stays sealed."
      },
      {
        "kind": "improved",
        "text": "Audio analysis finds chords and melody, keeps an index of its analyses, and writes an Audio Map an agent can query by range."
      },
      {
        "kind": "improved",
        "text": "An enrichment plan shows its price and your money budget before it runs, and names conflicts up front."
      },
      {
        "kind": "improved",
        "text": "Media providers are flat connections with capability matching, ordered routes and a visible fallback; a task a provider accepted is never sent elsewhere."
      },
      {
        "kind": "improved",
        "text": "The breakdown workspace opens on entry, and an agent can open, find, probe and index stored shots without changing them."
      },
      {
        "kind": "improved",
        "text": "First run finds the agents and providers on this computer; setup writes the model you pick, and the chat starts with it."
      },
      {
        "kind": "fixed",
        "text": "A graded copy no longer leaks its source offset into the original file, a saved bundle keeps its keyframes through a rename, and a cover export keeps the bitrate you asked for."
      },
      {
        "kind": "fixed",
        "text": "Many smaller fixes. The changelog lists every change."
      }
    ],
    "zh-CN": [
      {
        "kind": "new",
        "text": "从参考片拟合一个 look，套用到自己的镜头上：调色编辑器新增“looks”页签，套用前可以预览。"
      },
      {
        "kind": "new",
        "text": "调色编辑器里每个色彩区域都以证据卡显示，并附上可查看的拆解与套用任务。"
      },
      {
        "kind": "new",
        "text": "首次导入、删除原声和导出前，各会列出一次简短的风险清单，每台电脑只显示一次。"
      },
      {
        "kind": "new",
        "text": "模型卡说明每个模型能做什么，一个环境准备面板告诉你这台电脑是否就绪。"
      },
      {
        "kind": "new",
        "text": "设置 → 服务：可以添加自己的媒体服务和模型；它们会进入素材选择器，密钥始终封存。"
      },
      {
        "kind": "improved",
        "text": "音频分析能找出和弦与旋律，保存分析索引，并写出智能体可按区间查询的 Audio Map。"
      },
      {
        "kind": "improved",
        "text": "增强计划在运行前显示价格和金额预算，并提前列出冲突。"
      },
      {
        "kind": "improved",
        "text": "媒体服务商改为扁平连接，按能力匹配、按顺序路由并显示回退；服务商已接收的任务不会再发往别处。"
      },
      {
        "kind": "improved",
        "text": "拆解工作区打开即进入分析；智能体可以打开、查找、探测和索引已存的镜头，而不改动它们。"
      },
      {
        "kind": "improved",
        "text": "首次运行会找到这台电脑上的智能体和模型服务；向导写入你选的模型，聊天随即使用它。"
      },
      {
        "kind": "fixed",
        "text": "调色副本不再把源偏移带进原片，保存的 bundle 改名后关键帧不再冲突，封面导出会保留你指定的码率。"
      },
      {
        "kind": "fixed",
        "text": "还有许多小修复，更新日志列出了全部改动。"
      }
    ],
    "ja": [
      {
        "kind": "new",
        "text": "参照クリップからルックを作り、自分のショットに適用できます。カラーエディターに「ルック」タブが加わり、適用前にプレビューできます。"
      },
      {
        "kind": "new",
        "text": "カラーエディターでは各ゾーンの色を証拠カードとして表示し、分解と適用のタスクを確認できます。"
      },
      {
        "kind": "new",
        "text": "最初の読み込み、音声の分離、書き出しの前に、短いリスク一覧をコンピューターごとに一度だけ表示します。"
      },
      {
        "kind": "new",
        "text": "モデルカードが各モデルにできることを示し、1 つの環境パネルがこのコンピューターの準備状況を示します。"
      },
      {
        "kind": "new",
        "text": "設定 → サービス：独自のメディアサービスとモデルを追加できます。モデルと声は選択肢に加わり、キーは封印されたままです。"
      },
      {
        "kind": "improved",
        "text": "音声解析がコードとメロディを見つけ、解析インデックスを保存し、エージェントが範囲で問い合わせできる Audio Map を書き出します。"
      },
      {
        "kind": "improved",
        "text": "エンリッチ計画は実行前に価格と金額の予算を示し、衝突を先に列挙します。"
      },
      {
        "kind": "improved",
        "text": "メディアプロバイダーはフラットな接続になり、能力で照合し、順序付きでルーティングし、フォールバックを表示します。受け付けたタスクを別の場所へ再送しません。"
      },
      {
        "kind": "improved",
        "text": "分解ワークスペースは開くとすぐ分析に入り、エージェントは保存済みショットを変更せずに開く・探す・調べる・索引化できます。"
      },
      {
        "kind": "improved",
        "text": "初回起動でこのコンピューターのエージェントとプロバイダーを見つけ、ウィザードが選んだモデルを書き込み、チャットがそれを使います。"
      },
      {
        "kind": "fixed",
        "text": "グレーディング済みコピーの元ファイルのオフセットが原画に漏れなくなり、保存したバンドルのキーフレームは名前変更後も競合せず、カバーの書き出しは指定したビットレートを保ちます。"
      },
      {
        "kind": "fixed",
        "text": "その他多数の修正。変更履歴にすべての変更があります。"
      }
    ],
    "ko": [
      {
        "kind": "new",
        "text": "참조 클립에서 룩을 만들어 내 샷에 적용할 수 있습니다. 컬러 편집기에 \"룩\" 탭이 생겨 적용 전에 미리 볼 수 있습니다."
      },
      {
        "kind": "new",
        "text": "컬러 편집기에서 각 색상 영역을 증거 카드로 보여 주고, 확인할 수 있는 분해·적용 작업을 함께 표시합니다."
      },
      {
        "kind": "new",
        "text": "처음 가져오기, 오디오 분리, 내보내기 전에 짧은 위험 목록을 컴퓨터마다 한 번씩 보여 줍니다."
      },
      {
        "kind": "new",
        "text": "모델 카드가 각 모델이 할 수 있는 일을 알려 주고, 하나의 환경 패널이 이 컴퓨터가 준비되었는지 알려 줍니다."
      },
      {
        "kind": "new",
        "text": "설정 → 서비스: 나만의 미디어 서비스와 모델을 추가할 수 있습니다. 모델과 음성은 선택 목록에 들어가고 키는 봉인된 채로 남습니다."
      },
      {
        "kind": "improved",
        "text": "오디오 분석이 코드와 멜로디를 찾아 분석 인덱스를 저장하고, 에이전트가 구간으로 조회할 수 있는 Audio Map을 씁니다."
      },
      {
        "kind": "improved",
        "text": "보강 계획은 실행 전에 가격과 금액 예산을 보여 주고, 충돌을 미리 나열합니다."
      },
      {
        "kind": "improved",
        "text": "미디어 제공자는 평면 연결이 되어 능력으로 맞추고, 순서대로 라우팅하며, 대체 경로를 보여 줍니다. 제공자가 받아들인 작업은 다른 곳으로 다시 보내지 않습니다."
      },
      {
        "kind": "improved",
        "text": "분해 작업 공간은 열면 바로 분석으로 들어가며, 에이전트는 저장된 샷을 바꾸지 않고 열고 찾고 조사하고 색인할 수 있습니다."
      },
      {
        "kind": "improved",
        "text": "첫 실행에서 이 컴퓨터의 에이전트와 제공자를 찾고, 마법사가 고른 모델을 기록하며, 채팅이 그것을 사용합니다."
      },
      {
        "kind": "fixed",
        "text": "색 보정 사본의 원본 오프셋이 원본 파일로 새지 않고, 저장한 번들의 키프레임은 이름을 바꿔도 충돌하지 않으며, 커버 내보내기는 지정한 비트레이트를 지킵니다."
      },
      {
        "kind": "fixed",
        "text": "그 밖의 많은 수정. 변경 기록에 모든 변경이 있습니다."
      }
    ],
    "es": [
      {
        "kind": "new",
        "text": "Crea un look a partir de un clip de referencia y aplícalo a tus planos: el editor de Color tiene una pestaña Looks con vista previa."
      },
      {
        "kind": "new",
        "text": "Cada zona de color del editor de Color se muestra como una tarjeta de evidencia, con tareas de desglose y aplicación que puedes seguir."
      },
      {
        "kind": "new",
        "text": "La primera importación, el desenlace del audio y la exportación muestran una breve lista de riesgos, una vez por ordenador."
      },
      {
        "kind": "new",
        "text": "Las tarjetas de modelo dicen qué puede hacer cada modelo, y un panel de entorno dice si este ordenador está listo."
      },
      {
        "kind": "new",
        "text": "Ajustes → Servicios: añade tu propio servicio de medios y sus modelos; entran en los selectores y la clave sigue sellada."
      },
      {
        "kind": "improved",
        "text": "El análisis de audio encuentra acordes y melodía, guarda un índice de análisis y escribe un Audio Map que el agente puede consultar por rango."
      },
      {
        "kind": "improved",
        "text": "Un plan de enriquecimiento muestra su precio y tu presupuesto antes de ejecutarse, y nombra los conflictos por adelantado."
      },
      {
        "kind": "improved",
        "text": "Los proveedores de medios son conexiones planas con emparejamiento por capacidad, rutas ordenadas y una alternativa visible; una tarea que un proveedor aceptó no se reenvía a otro."
      },
      {
        "kind": "improved",
        "text": "El espacio de desglose se abre directamente en el análisis, y el agente puede abrir, buscar, sondear e indexar planos guardados sin cambiarlos."
      },
      {
        "kind": "improved",
        "text": "El primer arranque encuentra los agentes y proveedores de este ordenador; el asistente escribe el modelo que eliges y el chat lo usa."
      },
      {
        "kind": "fixed",
        "text": "Una copia etalonada ya no filtra el desplazamiento de su origen al archivo original, los fotogramas clave de un paquete guardado sobreviven a un cambio de nombre, y la exportación de portada mantiene la tasa de bits pedida."
      },
      {
        "kind": "fixed",
        "text": "Muchas correcciones menores. El registro de cambios recoge cada cambio."
      }
    ]
  }
};

/** -1, 0 or 1 as `a` is older than, the same as or newer than `b` (x.y.z; a pre-release is older than its release). */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const at = v.indexOf('-');
    return { parts: (at < 0 ? v : v.slice(0, at)).split('.').map((n) => Number(n) || 0), pre: at < 0 ? '' : v.slice(at + 1) };
  };
  const x = parse(a), y = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.parts[i] ?? 0) - (y.parts[i] ?? 0);
    if (d) return Math.sign(d);
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return Math.sign(x.pre.localeCompare(y.pre, 'en', { numeric: true }));
}

/** This release's notes when `version` is this release, else null. */
export function releaseNotes(version: string, release: ReleaseNotes = RELEASE): ReleaseNotes | null {
  return compareVersions(release.version, version) === 0 ? release : null;
}

/** Said on the window to show this release's notes again (Settings → About, Developer's preview). */
export const WHATS_NEW_EVENT = 'openfilm:whats-new';
export function showWhatsNew(): void {
  window.dispatchEvent(new CustomEvent(WHATS_NEW_EVENT));
}
