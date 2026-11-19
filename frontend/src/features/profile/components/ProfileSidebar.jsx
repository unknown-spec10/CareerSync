import { Lock, BookOpen, Briefcase, Code, Coins, Upload, User } from 'lucide-react'

/**
 * Static section index for the profile page. Purely navigational: the anchors
 * point at the ids each section renders.
 */
export default function ProfileSidebar() {
  return (
    <aside className="lg:col-span-1">
      <div className="rounded-panel bg-primary-800 text-white p-6 sticky top-24 shadow-soft-sm">
        <h3 className="font-display text-title font-bold mb-4 pb-4 border-b border-white/20">Sections</h3>
        <nav className="space-y-2">
          <a href="#personal" className="block px-4 py-2 rounded-card hover:bg-primary-700 transition">
            <User className="w-4 h-4 inline mr-2" />
            Personal Information
          </a>
          <a href="#education" className="block px-4 py-2 rounded-card hover:bg-primary-700 transition">
            <BookOpen className="w-4 h-4 inline mr-2" />
            Education
          </a>
          <a href="#experience" className="block px-4 py-2 rounded-card hover:bg-primary-700 transition">
            <Briefcase className="w-4 h-4 inline mr-2" />
            Experience
          </a>
          <a href="#resume" className="block px-4 py-2 rounded-card hover:bg-primary-700 transition">
            <Upload className="w-4 h-4 inline mr-2" />
            Resume
          </a>
          <a href="#skills" className="block px-4 py-2 rounded-card hover:bg-primary-700 transition">
            <Code className="w-4 h-4 inline mr-2" />
            Skills
          </a>
          <a href="#credits" className="block px-4 py-2 rounded-card hover:bg-primary-700 transition">
            <Coins className="w-4 h-4 inline mr-2" />
            Credits
          </a>
          <a href="#security" className="block px-4 py-2 rounded-card hover:bg-primary-700 transition">
            <Lock className="w-4 h-4 inline mr-2" />
            Security
          </a>
        </nav>
      </div>
    </aside>
  )
}
