"""Make a scene's tinted glass and water bakeable: Refraction where Transparent is mixed with a surface, except for shadow rays.

blender -b IN.blend --python fix_glass.py -- OUT.blend

A bake records Transparent mixed with a surface as black. Window panes (nothing but Transparent and Glossy) stay as they are.
"""
import bpy, sys
for m in bpy.data.materials:
    if not m.node_tree or not {'BSDF_TRANSPARENT', 'BSDF_PRINCIPLED'} <= {n.type for n in m.node_tree.nodes}: continue
    if not any(o.type == 'MESH' and m.name in o.data.materials for o in bpy.data.objects): continue
    nt = m.node_tree
    for clear in [n for n in nt.nodes if n.type == 'BSDF_TRANSPARENT']:
        users = [l.to_socket for l in clear.outputs[0].links]
        bend = nt.nodes.new('ShaderNodeBsdfRefraction')
        c = clear.inputs['Color']
        bend.inputs['Color'].default_value = c.default_value
        if c.is_linked: nt.links.new(c.links[0].from_socket, bend.inputs['Color'])
        bend.inputs['Roughness'].default_value = 0
        bend.inputs['IOR'].default_value = 1.0
        ray, mix = nt.nodes.new('ShaderNodeLightPath'), nt.nodes.new('ShaderNodeMixShader')
        nt.links.new(ray.outputs['Is Shadow Ray'], mix.inputs[0])
        nt.links.new(bend.outputs[0], mix.inputs[1]); nt.links.new(clear.outputs[0], mix.inputs[2])
        for s in users: nt.links.new(mix.outputs[0], s)
        print('>> fixed', m.name)
bpy.ops.wm.save_as_mainfile(filepath=sys.argv[-1], compress=True)
