import type {
  JupyterFrontEnd,
  JupyterFrontEndPlugin
} from '@jupyterlab/application';
import { INotebookTracker, NotebookPanel } from '@jupyterlab/notebook';
import { PageConfig } from '@jupyterlab/coreutils';
import type { IRenderMimeRegistry } from '@jupyterlab/rendermime';
import type { IRenderMime } from '@jupyterlab/rendermime-interfaces';

const WIDGET_VIEW_MIMETYPE = 'application/vnd.jupyter.widget-view+json';

/**
 * With server-side execution, outputs arrive over the YDoc websocket while
 * widget `comm_open` messages arrive over the kernel websocket and are
 * processed one at a time, so a widget-view output can render before its model
 * is registered. WidgetRenderer then stops at one of these two texts and never
 * retries, even though the model usually registers a few tens of milliseconds
 * later.
 *
 * See https://github.com/jupyter-widgets/ipywidgets/issues/4026 — remove this
 * plugin once ipywidgets recovers from late model registration upstream.
 */
const MODEL_NOT_FOUND_TEXT = 'Error displaying widget: model not found';
const LOADING_TEXT = 'Loading widget...';

const RETRY_TIMEOUT_MS = 15_000;
const POLL_MS = 50;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function needsRetry(renderer: IRenderMime.IRenderer): boolean {
  const text = renderer.node.textContent;
  return text === MODEL_NOT_FOUND_TEXT || text === LOADING_TEXT;
}

/**
 * WidgetRenderer keeps its manager in a private PromiseDelegate. Returns null
 * if that private shape ever changes, so the wrapper degrades to stock behavior
 * instead of breaking.
 */
async function getManager(renderer: IRenderMime.IRenderer): Promise<any> {
  try {
    const promise = (renderer as any)._manager?.promise;
    if (!promise) {
      return null;
    }
    return await Promise.race([promise, sleep(1000).then(() => null)]);
  } catch {
    return null;
  }
}

/**
 * Wrap a WidgetRenderer to retry a failed render once the model registers.
 */
function wrapRenderer(renderer: IRenderMime.IRenderer): IRenderMime.IRenderer {
  const originalRenderModel = renderer.renderModel.bind(renderer);
  // Invalidates in-flight retry loops when a newer render call arrives.
  let epoch = 0;

  renderer.renderModel = async (
    model: IRenderMime.IMimeModel
  ): Promise<void> => {
    const myEpoch = ++epoch;
    await originalRenderModel(model);
    if (!needsRetry(renderer)) {
      return;
    }

    const modelId = (model.data[WIDGET_VIEW_MIMETYPE] as any)?.model_id;
    const manager = await getManager(renderer);
    if (!manager || typeof manager.has_model !== 'function' || !modelId) {
      return;
    }

    const deadline = Date.now() + RETRY_TIMEOUT_MS;
    while (!renderer.isDisposed && epoch === myEpoch && Date.now() < deadline) {
      if (manager.has_model(modelId)) {
        await originalRenderModel(model);
        if (!needsRetry(renderer)) {
          console.debug(
            `[server-documents] recovered widget render for model ${modelId}`
          );
          return;
        }
      }
      await sleep(POLL_MS);
    }
    // Past the deadline the model genuinely does not exist (e.g. outputs
    // restored from a previous kernel session), so keep the renderer's message.
  };
  return renderer;
}

/**
 * Intercept `addFactory` so the manager-bound widget-view factory, which
 * jupyterlab_widgets adds later once the kernel is ready, produces
 * retry-capable renderers.
 */
function patchNotebookRendermime(panel: NotebookPanel): void {
  const rendermime = panel.content.rendermime as IRenderMimeRegistry;
  if ((rendermime as any).__jsdWidgetRetryPatched) {
    return;
  }
  (rendermime as any).__jsdWidgetRetryPatched = true;

  const originalAddFactory = rendermime.addFactory.bind(rendermime);
  (rendermime as any).addFactory = (
    factory: IRenderMime.IRendererFactory,
    rank?: number
  ): void => {
    if (factory.mimeTypes?.includes(WIDGET_VIEW_MIMETYPE)) {
      const innerFactory = factory;
      factory = {
        ...innerFactory,
        createRenderer: (options: IRenderMime.IRendererOptions) =>
          wrapRenderer(innerFactory.createRenderer(options))
      };
    }
    originalAddFactory(factory, rank);
  };
}

export const widgetRendererRetryPlugin: JupyterFrontEndPlugin<void> = {
  id: '@jupyter-ai-contrib/server-documents:widget-renderer-retry',
  description:
    'Retries widget rendering while comm_open messages are still being processed.',
  autoStart: true,
  requires: [INotebookTracker],
  activate: (app: JupyterFrontEnd, tracker: INotebookTracker) => {
    if (PageConfig.getOption('serverSideExecution') !== 'true') {
      return;
    }
    tracker.forEach(patchNotebookRendermime);
    tracker.widgetAdded.connect((_, panel) => {
      patchNotebookRendermime(panel);
    });
  }
};
