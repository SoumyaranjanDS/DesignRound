import { describe, expect, it } from 'vitest';
import { toGraph } from '../src/canvas/toGraph.js';

describe('toGraph', () => {
  it('converts shapes, bound text, bound/unbound arrows, and free text notes while stripping coords/versions', () => {
    const elements = [
      {
        id: 'box1',
        type: 'rectangle',
        x: 100,
        y: 200,
        width: 120,
        height: 60,
        seed: 999,
        version: 4,
        isDeleted: false,
      },
      {
        id: 'txt1',
        type: 'text',
        containerId: 'box1',
        text: 'API Gateway',
        x: 110,
        y: 220,
        version: 2,
        isDeleted: false,
      },
      {
        id: 'db1',
        type: 'ellipse',
        x: 350,
        y: 200,
        width: 100,
        height: 80,
        version: 1,
        isDeleted: false,
      },
      {
        id: 'txt2',
        type: 'text',
        containerId: 'db1',
        text: 'Redis',
        isDeleted: false,
      },
      {
        id: 'arr1',
        type: 'arrow',
        startBinding: { elementId: 'box1' },
        endBinding: { elementId: 'db1' },
        isDeleted: false,
      },
      {
        id: 'arr1-label',
        type: 'text',
        containerId: 'arr1',
        text: 'GET /short',
        isDeleted: false,
      },
      {
        id: 'arr2',
        type: 'arrow',
        startBinding: { elementId: 'db1' },
        endBinding: null,
        isDeleted: false,
      },
      {
        id: 'free1',
        type: 'text',
        containerId: null,
        text: '100k QPS read',
        isDeleted: false,
      },
      {
        id: 'deleted-box',
        type: 'diamond',
        isDeleted: true,
      },
    ];

    const graph = toGraph(elements);

    expect(graph.nodes).toEqual([
      { id: 'box1', kind: 'rectangle', label: 'API Gateway' },
      { id: 'db1', kind: 'ellipse', label: 'Redis' },
    ]);
    expect(graph.edges).toEqual([
      { id: 'arr1', from: 'box1', to: 'db1', label: 'GET /short' },
      { id: 'arr2', from: 'db1', to: null },
    ]);
    expect(graph.notes).toEqual(['100k QPS read']);
    expect(graph.nodes[0].x).toBeUndefined();
    expect(graph.nodes[0].version).toBeUndefined();
    expect(graph.nodes[0].seed).toBeUndefined();
  });

  it('handles real Excalidraw groups, frames, freedraw scribbles, unlabeled shapes, and arrow-to-arrow bindings', () => {
    const elements = [
      { id: 'f1', type: 'frame', name: 'Core Path', x: 0, y: 0, width: 500, height: 400 },
      {
        id: 'scribble',
        type: 'freedraw',
        points: [
          [0, 0],
          [10, 10],
        ],
        isDeleted: false,
      },
      { id: 'unlabeled', type: 'rectangle', groupIds: ['g1'], isDeleted: false },
      {
        id: 'a1',
        type: 'arrow',
        startBinding: { elementId: 'unlabeled' },
        endBinding: null,
        isDeleted: false,
      },
      {
        id: 'a2',
        type: 'arrow',
        startBinding: { elementId: 'a1' },
        endBinding: { elementId: 'unlabeled' },
        isDeleted: false,
      },
    ];

    const graph = toGraph(elements);
    expect(graph.nodes).toEqual([{ id: 'unlabeled', kind: 'rectangle', label: '' }]);
    expect(graph.edges).toEqual([
      { id: 'a1', from: 'unlabeled', to: null },
      { id: 'a2', from: 'a1', to: 'unlabeled' },
    ]);
    expect(graph.notes).toEqual(['Frame: Core Path']);
  });
});
